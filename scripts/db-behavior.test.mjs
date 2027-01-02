import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { MIGRATIONS_DIR, createMigratedDb } from "./lib/pglite-supabase.mjs";
import { DEFAULT_PLAN_GROUPS } from "../js/data/plan-groups.mjs";
import { PLAN_INVITE_BATCH_MAX_RECIPIENTS } from "../js/modules/admin-bulk-plan-invite.mjs";
import { createRosterApp } from "./lib/plan-stats-roster-app.mjs";
import { BIBLE_BOOK_CHAPTERS } from "../supabase/functions/_shared/progress/bible-chapters.mjs";
import { CHURCH_CAMPAIGN, buildChurchCampaignDays, createChurchCampaignStageDefinitions, getChurchCampaignStageDefinition } from "../supabase/functions/_shared/progress/church-campaign.mjs";
import { buildRound1ReadDateMap, countLateCompletedDays } from "../supabase/functions/_shared/progress/schedule-progress.mjs";
import { computePlanScopedStreak } from "../supabase/functions/_shared/progress/team-progress.mjs";
import {
  PLAN_STATS_ROSTER_SUMMARY_RPC,
  buildPlanStatsRosterArgs,
  buildPlanStatsRosterSummaryArgs
} from "../supabase/functions/nlc-data/plan-stats-scope.ts";
import { shouldKeepAccountMember } from "../supabase/functions/_shared/account-member-guard.mjs";

// #594：在 PGlite 從空資料庫套用 supabase/migrations/ 的全部 migration，實際執行重要 RPC，把行為鎖住
//（test:changed 靠這個路徑字串，改了 migration 就會跑這支）。
// 以前測試套件沒有任何實際跑 SQL 的測試，權限守門、重算、fail closed 都只靠讀程式碼。

let db;

const ids = {
  region: "10000000-0000-4000-8000-000000000001",
  zone: "10000000-0000-4000-8000-000000000002",
  group: "10000000-0000-4000-8000-000000000003",
  admin: "20000000-0000-4000-8000-000000000001",
  member: "20000000-0000-4000-8000-000000000002",
  other: "20000000-0000-4000-8000-000000000003",
  adminAuth: "30000000-0000-4000-8000-000000000001",
  memberAuth: "30000000-0000-4000-8000-000000000002",
  plan: "40000000-0000-4000-8000-000000000001",
  quiz: "50000000-0000-4000-8000-000000000001",
  publication: "60000000-0000-4000-8000-000000000001"
};
const QUIZ_DATE = "2026-10-01";

const QUESTIONS = [
  { id: "q1", type: "single", payload: { prompt: "第一題", options: ["甲", "乙", "丙"] }, answerKey: 0, explanation: "原解說" },
  { id: "q2", type: "truefalse", payload: { prompt: "第二題" }, answerKey: true, explanation: "" }
];

const answer = (questionId, response, correct) => ({ questionId, response, correct, timeSpentSeconds: 5 });

/**
 * 以指定角色、JWT claims 執行（跟 PostgREST 一樣：SET ROLE＋request.jwt.claims），
 * 結束後一律 rollback，不影響其他測試。
 */
async function as(role, claims, fn) {
  let result;
  let failure;
  try {
    await db.transaction(async tx => {
      await tx.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ role, ...claims })]);
      await tx.exec(`SET LOCAL ROLE ${role}`);
      try {
        result = await fn(tx);
      } catch (error) {
        failure = error;
      }
      await tx.rollback();
    });
  } catch (error) {
    // PGlite 的 rollback() 會讓 transaction() 以中止結束；真正的錯誤記在 failure
    if (!failure && !/rollback|aborted/i.test(String(error?.message))) throw error;
  }
  if (failure) throw failure;
  return result;
}

const asService = fn => as("service_role", {}, fn);

async function seed() {
  const roleId = async code =>
    (await db.query(`SELECT id FROM public.role_definitions WHERE code = $1`, [code])).rows[0]?.id;
  const adminRole = await roleId("admin");
  const memberRole = await roleId("member");
  if (!adminRole || !memberRole) throw new Error("role_definitions 少了 admin／member");

  await db.query(`INSERT INTO public.great_regions (id, name) VALUES ($1, '大區 A')`, [ids.region]);
  await db.query(`INSERT INTO public.pastoral_zones (id, great_region_id, name) VALUES ($1, $2, '牧區 A-1')`, [ids.zone, ids.region]);
  await db.query(`INSERT INTO public.small_groups (id, pastoral_zone_id, name) VALUES ($1, $2, '小組 A-1-1')`, [ids.group, ids.zone]);
  // 0001 在 auth.users 上的 on_auth_user_created 讀 NEW.app_metadata（Supabase 的欄位叫 raw_app_meta_data），
  // 正式站登入走 Logto、不會新增 auth.users；這裡只要有那兩列給 profiles.auth_user_id 參照，略過 trigger。
  await db.exec(`SET session_replication_role = replica`);
  await db.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'admin@example.invalid'), ($2, 'member@example.invalid')`, [ids.adminAuth, ids.memberAuth]);
  await db.exec(`SET session_replication_role = DEFAULT`);
  const profile = (id, authId, name, role) => db.query(
    `INSERT INTO public.profiles (id, auth_user_id, name, role_id, great_region_id, pastoral_zone_id, small_group_id,
       great_region, pastoral_zone, small_group, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, '大區 A', '牧區 A-1', '小組 A-1-1', TRUE)`,
    [id, authId, name, role, ids.region, ids.zone, ids.group]
  );
  await profile(ids.admin, ids.adminAuth, "測試管理員", adminRole);
  await profile(ids.member, ids.memberAuth, "測試會友 0001", memberRole);
  await profile(ids.other, null, "測試會友 0002", memberRole);

  await db.query(
    `INSERT INTO public.global_plans (id, name, start_date, end_date, target_books) VALUES ($1, '測試計畫', '2026-09-01', '2026-12-31', ARRAY['GEN'])`,
    [ids.plan]
  );
  await db.query(
    `INSERT INTO public.daily_quizzes (id, global_plan_id, quiz_date, variant, questions, generation_status, review_status, reviewed_by, reviewed_at)
     VALUES ($1, $2, $3, 'A', $4, 'ready', 'approved', $5, now())`,
    [ids.quiz, ids.plan, QUIZ_DATE, JSON.stringify(QUESTIONS), ids.admin]
  );
  await db.query(
    `INSERT INTO public.quiz_publications (id, global_plan_id, quiz_date, quiz_id, small_group_id, published_by, publisher_role, scope_type)
     VALUES ($1, $2, $3, $4, $5, $6, 'admin', 'group')`,
    [ids.publication, ids.plan, QUIZ_DATE, ids.quiz, ids.group, ids.admin]
  );
  // member 答 q1=1（舊正解 0 → 錯）、q2=true（對）；other 答 q1=0（對）、q2=false（錯）。兩人都 1 分。
  const attempt = (userId, answers, score) => db.query(
    `INSERT INTO public.quiz_attempts (publication_id, user_id, answers, score, total, status, completed_at)
     VALUES ($1, $2, $3, $4, 2, 'submitted', now())`,
    [ids.publication, userId, JSON.stringify(answers), score]
  );
  await attempt(ids.member, [answer("q1", 1, false), answer("q2", true, true)], 1);
  await attempt(ids.other, [answer("q1", 0, true), answer("q2", false, false)], 1);
}

beforeAll(async () => {
  db = await createMigratedDb();
  await seed();
}, 120_000);

afterAll(async () => {
  await db?.close();
});

const setAnswerKey = (tx, answerKey, actorId) => tx.query(
  `SELECT public.set_daily_quiz_answer_key($1, $2, 'q1', $3::jsonb, NULL, $4) AS result`,
  [ids.plan, QUIZ_DATE, JSON.stringify(answerKey), actorId]
);

describe("小測驗更正答案（set_daily_quiz_answer_key，#590）", () => {
  it("只有系統管理員能更正：會友被擋", async () => {
    await expect(asService(tx => setAnswerKey(tx, 1, ids.member))).rejects.toThrow(/quiz_publish_admin_only/);
  });

  it("authenticated 不能冒用別人的身分（p_actor_id 只給 service_role）", async () => {
    await expect(as("authenticated", { sub: ids.memberAuth }, tx => setAnswerKey(tx, 1, ids.admin)))
      .rejects.toThrow(/actor_override_forbidden/);
  });

  it("authenticated 用自己的身分、但不是管理員 → 被擋", async () => {
    await expect(as("authenticated", { sub: ids.memberAuth }, tx => setAnswerKey(tx, 1, null)))
      .rejects.toThrow(/quiz_publish_admin_only/);
  });

  it("anon 完全不能執行", async () => {
    await expect(as("anon", {}, tx => setAnswerKey(tx, 1, null))).rejects.toThrow(/permission denied/);
  });

  it("更正後所有作答重新判對錯、重算分數，並記下原本的正解", async () => {
    const outcome = await asService(async tx => {
      const { rows: [{ result }] } = await setAnswerKey(tx, 1, ids.admin);
      const { rows: attempts } = await tx.query(
        `SELECT user_id, score, answers FROM public.quiz_attempts WHERE publication_id = $1 ORDER BY user_id`,
        [ids.publication]
      );
      const { rows: [{ questions }] } = await tx.query(`SELECT questions FROM public.daily_quizzes WHERE id = $1`, [ids.quiz]);
      return { result, attempts, questions };
    });

    expect(outcome.result).toMatchObject({ changed: true, previousAnswer: 0, answerKey: 1, attemptsUpdated: 2, scoresChanged: 2 });
    const byUser = Object.fromEntries(outcome.attempts.map(row => [row.user_id, row]));
    expect(byUser[ids.member].score).toBe(2);
    expect(byUser[ids.member].answers[0].correct).toBe(true);
    expect(byUser[ids.other].score).toBe(0);
    expect(byUser[ids.other].answers[0].correct).toBe(false);
    expect(outcome.questions[0].answerKey).toBe(1);
    expect(outcome.questions[0].answerCorrected).toMatchObject({ by: ids.admin, originalAnswer: 0 });
    // 其他題不動
    expect(outcome.questions[1]).toEqual(QUESTIONS[1]);

    // as() 結束後 rollback：其他測試看到的還是原本的資料
    const { rows } = await db.query(`SELECT score FROM public.quiz_attempts WHERE publication_id = $1`, [ids.publication]);
    expect(rows.map(row => row.score)).toEqual([1, 1]);
  });

  it("新正解要符合題型", async () => {
    await expect(asService(tx => setAnswerKey(tx, 5, ids.admin))).rejects.toThrow(/invalid_quiz_answer_key/);
    await expect(asService(tx => setAnswerKey(tx, true, ids.admin))).rejects.toThrow(/invalid_quiz_answer_key/);
  });

  it("已核准的題目不能直接改（只有更正 RPC 能放行）", async () => {
    await expect(asService(tx => tx.query(
      `UPDATE public.daily_quizzes SET questions = '[]'::jsonb WHERE id = $1`, [ids.quiz]
    ))).rejects.toThrow(/quiz_approval_locked/);
  });
});

describe("總表規則更新時的階段清理（cleanup_removed_church_campaign_stages，#634）", () => {
  const MASTER = "00000000-0000-0000-c026-000000002029";
  const stages = numbers => JSON.stringify(numbers.map(stageNo => ({ stageNo })));
  const count = async (tx, sql) => (await tx.query(sql)).rows[0].n;
  const monthlyPlans = tx => count(tx, `SELECT count(*)::int AS n FROM public.global_plans WHERE rules->>'presetKey' LIKE 'church_r1final_2026%'`);
  const stagePlans = tx => count(tx, `SELECT count(*)::int AS n FROM public.global_plans WHERE id::text LIKE '00000000-0000-0000-c026-0000000000%'`);

  /** 以資料庫擁有者身分執行，結束後一律 rollback。 */
  async function inRollback(fn) {
    let result;
    let failure;
    try {
      await db.transaction(async tx => {
        try {
          // 只看清理觸發器：最小的 stages 不夠 sync 觸發器實體化階段
          await tx.exec(`ALTER TABLE public.global_plans DISABLE TRIGGER trg_sync_church_campaign_stage_plans`);
          // 10 月利未記（月度期末賽）放一筆報名＋打卡；略過「階段未開放」的檢查
          await tx.exec(`SET LOCAL session_replication_role = replica`);
          const { rows } = await tx.query(
            `INSERT INTO public.reading_plans (user_id, global_plan_id, name, start_date, end_date, target_books)
             SELECT $1, id, name, start_date, end_date, target_books FROM public.global_plans
             WHERE rules->>'presetKey' = 'church_r1final_2026_10' RETURNING id`,
            [ids.member]
          );
          await tx.query(`INSERT INTO public.reading_logs (user_id, plan_id, book, chapter) VALUES ($1, $2, '利未記', 1)`, [ids.member, rows[0].id]);
          await tx.exec(`SET LOCAL session_replication_role = DEFAULT`);
          result = await fn(tx, rows[0].id);
        } catch (error) {
          failure = error;
        }
        await tx.rollback();
      });
    } catch (error) {
      if (!failure && !/rollback|aborted/i.test(String(error?.message))) throw error;
    }
    if (failure) throw failure;
    return result;
  }

  it("重新發布（stages 1～10）不會刪掉全教會月度期末賽和會友的報名、打卡", async () => {
    const outcome = await inRollback(async (tx, enrollmentId) => {
      const before = { monthly: await monthlyPlans(tx), stages: await stagePlans(tx) };
      await tx.query(`UPDATE public.global_plans SET rules = rules || jsonb_build_object('stages', $1::jsonb) WHERE id = $2`, [stages([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), MASTER]);
      return {
        before,
        monthly: await monthlyPlans(tx),
        stages: await stagePlans(tx),
        enrollments: await count(tx, `SELECT count(*)::int AS n FROM public.reading_plans WHERE id = '${enrollmentId}'`),
        logs: await count(tx, `SELECT count(*)::int AS n FROM public.reading_logs WHERE plan_id = '${enrollmentId}'`)
      };
    });
    expect(outcome.before.monthly).toBe(4);
    expect(outcome).toMatchObject({ monthly: 4, stages: outcome.before.stages, enrollments: 1, logs: 1 });
  });

  it("總表真的移除某個階段時，照舊刪掉那個階段的計畫；月度期末賽不受影響", async () => {
    const outcome = await inRollback(async tx => {
      await tx.query(`UPDATE public.global_plans SET rules = rules || jsonb_build_object('stages', $1::jsonb) WHERE id = $2`, [stages([1, 2, 3, 4, 5, 6, 7, 8, 9]), MASTER]);
      return {
        stage10: await count(tx, `SELECT count(*)::int AS n FROM public.global_plans WHERE id = '00000000-0000-0000-c026-000000000010'`),
        stage9: await count(tx, `SELECT count(*)::int AS n FROM public.global_plans WHERE id = '00000000-0000-0000-c026-000000000009'`),
        monthly: await monthlyPlans(tx)
      };
    });
    expect(outcome).toEqual({ stage10: 0, stage9: 1, monthly: 4 });
  });

  it("總表 rules 沒有 stages 陣列時更新：什麼都不刪", async () => {
    const outcome = await inRollback(async tx => {
      const before = await stagePlans(tx);
      await tx.query(`UPDATE public.global_plans SET rules = rules - 'stages' WHERE id = $1`, [MASTER]);
      await tx.query(`UPDATE public.global_plans SET rules = rules || '{"stages":"not-an-array"}'::jsonb WHERE id = $1`, [MASTER]);
      return { before, stages: await stagePlans(tx), monthly: await monthlyPlans(tx) };
    });
    expect(outcome).toEqual({ before: outcome.before, stages: outcome.before, monthly: 4 });
    expect(outcome.before).toBeGreaterThan(0);
  });
});

describe("第三階段拆成每月一張計畫（#822）", () => {
  const JAN = "00000000-0000-0000-c026-000000000003";
  const FEB = "00000000-0000-0000-c126-000000202702";
  const MAR = "00000000-0000-0000-c126-000000202703";
  const MASTER = "00000000-0000-0000-c026-000000002029";
  const MIGRATION_SQL = readFileSync(`${MIGRATIONS_DIR}20270102065702_second_round_warmup_monthly_split.sql`, "utf8")
    .replace(/^(BEGIN|COMMIT);$/gm, "");
  const rows = async (tx, sql, params) => (await tx.query(sql, params)).rows;
  const planRows = tx => rows(tx, `SELECT id, name, description, start_date::text, end_date::text, target_books, is_hidden, rules
    FROM public.global_plans WHERE id IN ($1, $2, $3) ORDER BY start_date`, [JAN, FEB, MAR]);

  /** 以資料庫擁有者身分執行，結束後一律 rollback。 */
  async function inRollback(fn) {
    let result;
    let failure;
    try {
      await db.transaction(async tx => {
        try { result = await fn(tx); } catch (error) { failure = error; }
        await tx.rollback();
      });
    } catch (error) {
      if (!failure && !/rollback|aborted/i.test(String(error?.message))) throw error;
    }
    if (failure) throw failure;
    return result;
  }

  /** 放一筆 1 月的報名＋打卡（略過開放日檢查），回傳報名 id。 */
  async function seedJanuary(tx, logs, { round = 1 } = {}) {
    await tx.exec(`SET LOCAL session_replication_role = replica`);
    const [{ id }] = await rows(tx, `INSERT INTO public.reading_plans (user_id, global_plan_id, name, start_date, end_date, target_books, current_round)
      VALUES ($1, $2, '第3階段｜第二輪熱身賽', '2027-01-01', '2027-03-31', ARRAY['約書亞記','士師記','路得記','撒母耳記上','撒母耳記下'], $3) RETURNING id`, [ids.member, JAN, round]);
    for (const [book, chapter, logRound, readAt] of logs) {
      await tx.query(`INSERT INTO public.reading_logs (user_id, plan_id, book, chapter, round, read_at) VALUES ($1, $2, $3, $4, $5, $6)`,
        [ids.member, id, book, chapter, logRound, readAt]);
    }
    await tx.exec(`SET LOCAL session_replication_role = DEFAULT`);
    return id;
  }
  const join = async (tx, globalPlanId) => (await rows(tx, `INSERT INTO public.reading_plans (user_id, global_plan_id, name, start_date, end_date, target_books)
    SELECT $1, id, name, start_date, end_date, target_books FROM public.global_plans WHERE id = $2 RETURNING id`, [ids.member, globalPlanId]))[0].id;

  it("三張計畫和銅獎分組跟前端內建定義一致；2、3 月先鎖住", async () => {
    const plans = await inRollback(planRows);
    const definitions = createChurchCampaignStageDefinitions().filter(stage => stage.stageNo === 3);
    expect(plans.map(({ is_hidden: _hidden, ...plan }) => plan)).toEqual(definitions.map(d => ({
      id: d.id, name: d.name, description: d.description, start_date: d.startDate, end_date: d.endDate, target_books: d.books, rules: d
    })));
    expect(plans.slice(1).every(plan => plan.is_hidden)).toBe(true);

    const expected = DEFAULT_PLAN_GROUPS.find(group => group.key === "r2warmup_church");
    const [group] = await inRollback(tx => rows(tx, `SELECT id, name, rules FROM public.plan_groups WHERE key = 'r2warmup_church'`));
    const members = await inRollback(tx => rows(tx, `SELECT plan_id, slot FROM public.plan_group_members WHERE group_id = $1 ORDER BY plan_id`, [group.id]));
    expect(group).toMatchObject({ name: expected.name, rules: expected.rules });
    expect(members).toEqual(expected.members.map(member => ({ plan_id: member.planId, slot: member.slot })));
  });

  it("套用在已經有人報名的環境：報名原地縮小、打卡一筆不少、開放狀態不變；重跑結果相同", async () => {
    const outcome = await inRollback(async tx => {
      await tx.query(`UPDATE public.global_plans SET is_hidden = FALSE, end_date = '2027-03-31', name = '舊' WHERE id = $1`, [JAN]);
      const id = await seedJanuary(tx, [["約書亞記", 1, 1, "2027-01-01T01:00:00Z"], ["撒母耳記上", 1, 1, "2027-01-02T01:00:00Z"]]);
      await tx.exec(MIGRATION_SQL);
      await tx.exec(MIGRATION_SQL);
      return {
        plans: await planRows(tx),
        enrollment: (await rows(tx, `SELECT name, end_date::text, target_books, current_round FROM public.reading_plans WHERE id = $1`, [id]))[0],
        logs: (await rows(tx, `SELECT count(*)::int AS n FROM public.reading_logs WHERE plan_id = $1`, [id]))[0].n
      };
    });
    expect(outcome.plans.map(plan => plan.is_hidden)).toEqual([false, true, true]);
    expect(outcome.enrollment).toEqual({
      name: outcome.plans[0].name, end_date: "2027-01-31", target_books: ["約書亞記", "士師記", "路得記"], current_round: 1
    });
    expect(outcome.logs).toBe(2);
  });

  it("總表規則更新：同步跳過第 3 階段，三張計畫不變、沒有被刪", async () => {
    const outcome = await inRollback(async tx => {
      const before = await planRows(tx);
      // 只留第 2、3 階段：其他階段不是這裡要看的，兩個都該被跳過
      const stages = CHURCH_CAMPAIGN.stages.filter(stage => [2, 3].includes(stage.stageNo));
      await tx.query(`UPDATE public.global_plans SET rules = $1::jsonb WHERE id = $2`, [JSON.stringify({ ...CHURCH_CAMPAIGN, stages }), MASTER]);
      return { before, after: await planRows(tx) };
    });
    expect(outcome.after).toHaveLength(3);
    expect(outcome.after).toEqual(outcome.before);
  });

  it("加入 2 月時把 1 月報名上的撒母耳記上搬過去（1 月已截止、2 月還沒開始也可以），保留時間與遍次", async () => {
    const outcome = await inRollback(async tx => {
      const january = await seedJanuary(tx, [
        ["約書亞記", 1, 3, "2027-01-02T03:00:00Z"],
        ["撒母耳記上", 1, 1, "2027-01-01T01:00:00Z"],
        ["撒母耳記上", 1, 2, "2027-01-01T05:00:00Z"],
        ["撒母耳記上", 2, 2, "2027-01-01T06:00:00Z"],
        ["撒母耳記下", 1, 1, "2027-01-01T02:00:00Z"]
      ], { round: 3 });
      await tx.query(`UPDATE public.global_plans SET start_date = CURRENT_DATE - 35, end_date = CURRENT_DATE - 5 WHERE id = $1`, [JAN]);
      await tx.query(`UPDATE public.global_plans SET is_hidden = FALSE, start_date = CURRENT_DATE + 3, end_date = CURRENT_DATE + 30 WHERE id = $1`, [FEB]);
      const february = await join(tx, FEB);
      const logs = await rows(tx, `SELECT plan_id, book, chapter, round, read_at FROM public.reading_logs WHERE plan_id IN ($1, $2) ORDER BY read_at`, [january, february]);
      const [plan] = await rows(tx, `SELECT current_round, current_round_started_at FROM public.reading_plans WHERE id = $1`, [february]);
      // 放行只在搬移的當下：之後一般寫入照樣擋
      let blocked = null;
      try {
        await tx.query(`INSERT INTO public.reading_logs (user_id, plan_id, book, chapter) VALUES ($1, $2, '撒母耳記上', 9)`, [ids.member, february]);
      } catch (error) { blocked = String(error.message); }
      return { logs: logs.map(log => [log.plan_id === february ? "2月" : "1月", log.book, log.chapter, log.round, log.read_at.toISOString()]), plan, blocked };
    });
    expect(outcome.logs).toEqual([
      ["2月", "撒母耳記上", 1, 1, "2027-01-01T01:00:00.000Z"],
      ["1月", "撒母耳記下", 1, 1, "2027-01-01T02:00:00.000Z"],
      ["2月", "撒母耳記上", 1, 2, "2027-01-01T05:00:00.000Z"],
      ["2月", "撒母耳記上", 2, 2, "2027-01-01T06:00:00.000Z"],
      ["1月", "約書亞記", 1, 3, "2027-01-02T03:00:00.000Z"]
    ]);
    expect(outcome.plan.current_round).toBe(2);
    expect(outcome.plan.current_round_started_at.toISOString()).toBe("2027-01-01T05:00:00.000Z");
    expect(outcome.blocked).toMatch(/campaign_stage_progress_not_open/);
  });

  it("沒有讀過撒母耳記的人加入 2 月：從第一遍開始，1 月的打卡不動", async () => {
    const outcome = await inRollback(async tx => {
      const january = await seedJanuary(tx, [["約書亞記", 1, 2, "2027-01-02T03:00:00Z"]], { round: 2 });
      await tx.query(`UPDATE public.global_plans SET is_hidden = FALSE WHERE id = $1`, [FEB]);
      const february = await join(tx, FEB);
      return {
        round: (await rows(tx, `SELECT current_round FROM public.reading_plans WHERE id = $1`, [february]))[0].current_round,
        january: (await rows(tx, `SELECT count(*)::int AS n FROM public.reading_logs WHERE plan_id = $1`, [january]))[0].n
      };
    });
    expect(outcome).toEqual({ round: 1, january: 1 });
  });

  it("鎖住的 2 月不能加入；帶隊的上一張是 1 月", async () => {
    await expect(inRollback(tx => join(tx, FEB))).rejects.toThrow(/campaign_stage_not_open/);
    const [previous] = await inRollback(tx => rows(tx, `SELECT public.previous_campaign_stage_plan_id($1) AS feb, public.previous_campaign_stage_plan_id($2) AS mar`, [FEB, MAR]));
    expect(previous).toEqual({ feb: JAN, mar: FEB });
  });

  it("從 1、2 月建立大區梯次：自動編進該大區同一組，全教會那組不變；鐵獎的梯次不自動編組", async () => {
    const outcome = await asService(async tx => {
      const create = async source => (await rows(tx, `SELECT public.create_region_stage_cohort('大區 A', $1::uuid, '2027-02-01', '2027-02-28', TRUE, $2) AS result`, [source, ids.admin]))[0].result.planId;
      const jan = await create(JAN);
      const feb = await create(FEB);
      const deut = await create("00000000-0000-0000-c126-000000202612");
      const members = await rows(tx, `SELECT g.key, g.name, g.rules, m.plan_id, m.slot FROM public.plan_group_members m
        JOIN public.plan_groups g ON g.id = m.group_id WHERE g.key LIKE 'r2warmup_church%' OR m.plan_id = $1 ORDER BY g.key, m.slot DESC`, [deut]);
      return { jan, feb, members };
    });
    const church = outcome.members.filter(row => row.key === "r2warmup_church");
    const region = outcome.members.filter(row => row.key !== "r2warmup_church");
    expect(church).toHaveLength(3);
    expect(region.map(row => [row.key, row.name, row.plan_id, row.slot]).sort((a, b) => a[3].localeCompare(b[3], "en"))).toEqual([
      ["r2warmup_church:大區 A", "銅獎（大區 A）", outcome.feb, "撒母耳記上"],
      ["r2warmup_church:大區 A", "銅獎（大區 A）", outcome.jan, "約書亞記、士師記、路得記"]
    ].sort((a, b) => a[3].localeCompare(b[3], "en")));
    expect(region[0].rules).toEqual(church[0].rules);
  });
});

describe("牧養總覽的管理範圍（get_pastoral_overview）", () => {
  const overview = (wholeChurch, visibleIds) => asService(async tx => {
    const { rows: [{ result }] } = await tx.query(
      `SELECT public.get_pastoral_overview($1, NULL, $2, $3::uuid[], $4) AS result`,
      [ids.plan, wholeChurch, visibleIds, ids.admin]
    );
    return (result?.people ?? []).map(person => person.id).sort();
  });

  it("不是全教會、可見名單是空的或 NULL → 什麼都不回（fail closed）", async () => {
    expect(await overview(false, [])).toEqual([]);
    expect(await overview(false, null)).toEqual([]);
    expect(await overview(null, null)).toEqual([]);
  });

  it("只回可見名單裡的人", async () => {
    expect(await overview(false, [ids.member])).toEqual([ids.member]);
  });

  it("全教會看得到所有啟用中的帳號", async () => {
    expect(await overview(true, null)).toEqual([ids.admin, ids.member, ids.other].sort());
  });

  it("client 不能直接呼叫（只給 service_role）", async () => {
    await expect(as("authenticated", { sub: ids.adminAuth }, tx => tx.query(
      `SELECT public.get_pastoral_overview($1, NULL, TRUE, NULL, NULL)`, [ids.plan]
    ))).rejects.toThrow(/permission denied/);
  });

  // #700：小測驗只算已截止的發題；沒有小組的報名者收不到題；雲柱只算計畫期間、每人答題／答對／參加週
  it("小測驗只算已截止的發題，雲柱帶每人答題數與參加週", async () => {
    const outcome = await asService(async tx => {
      await tx.query(
        `INSERT INTO public.reading_plans (user_id, global_plan_id, name, start_date, end_date, target_books)
         SELECT person, gp.id, gp.name, gp.start_date, gp.end_date, gp.target_books
         FROM public.global_plans AS gp, unnest($2::uuid[]) AS person WHERE gp.id = $1`,
        [ids.plan, [ids.member, ids.other]]
      );
      // 今天的題還在作答時間內：不算「已發」
      const { rows: [{ id: todayQuiz }] } = await tx.query(
        `INSERT INTO public.daily_quizzes (global_plan_id, quiz_date, variant, questions, generation_status, review_status, reviewed_by, reviewed_at)
         VALUES ($1, (now() AT TIME ZONE 'Asia/Taipei')::date, 'A', $2, 'ready', 'approved', $3, now()) RETURNING id`,
        [ids.plan, JSON.stringify(QUESTIONS), ids.admin]
      );
      await tx.query(
        `INSERT INTO public.quiz_publications (global_plan_id, quiz_date, quiz_id, small_group_id, published_by, publisher_role, scope_type, answer_close_at)
         VALUES ($1, (now() AT TIME ZONE 'Asia/Taipei')::date, $2, $3, $4, 'admin', 'group', now() + interval '1 hour')`,
        [ids.plan, todayQuiz, ids.group, ids.admin]
      );
      // 沒有小組的報名者
      await tx.query(`UPDATE public.profiles SET small_group_id = NULL WHERE id = $1`, [ids.other]);
      const question = async riseDate => (await tx.query(
        `INSERT INTO public.lightning_quiz_questions (rise_date, rise_time_start, rise_time_end, question_type, payload, answer_key, status)
         VALUES ($1, '07:00', '10:00', 'single', $2::jsonb, '0'::jsonb, 'published') RETURNING id`,
        [riseDate, JSON.stringify({ prompt: "題目", options: ["甲", "乙"] })]
      )).rows[0].id;
      const played = (questionId, userId, correct) => tx.query(
        `INSERT INTO public.lightning_quiz_attempts (question_id, user_id, completed_at, elapsed_ms, response, is_correct)
         VALUES ($1, $2, now(), 3000, '0'::jsonb, $3)`, [questionId, userId, correct]
      );
      const inWindow = await question("2026-10-07");
      const beforePlan = await question("2026-08-20");
      await played(inWindow, ids.member, true);
      await played(beforePlan, ids.member, true);
      await played(inWindow, ids.other, false);

      const { rows: [{ result }] } = await tx.query(
        `SELECT public.get_pastoral_overview($1, NULL, TRUE, NULL, $2) AS result`, [ids.plan, ids.admin]
      );
      const { rows: [{ quiz }] } = await tx.query(
        `SELECT public.admin_api_plan_quiz($1, $2, NULL) AS quiz`, [ids.admin, ids.plan]
      );
      return { result, quiz };
    });
    const person = id => outcome.result.people.find(row => row.id === id);
    expect(outcome.result.quiz).toEqual({ days: 1 });
    expect(person(ids.member).quiz).toEqual({ published: 1, submitted: 1 });
    expect(person(ids.other).quiz).toEqual({ published: 0, submitted: 0 });
    expect(person(ids.member).lightning).toEqual({ answered: 1, correct: 1, weeks: ["2026-10-05"] });
    expect(person(ids.other).lightning).toEqual({ answered: 1, correct: 0, weeks: ["2026-10-05"] });
    expect(person(ids.admin).lightning).toEqual({ answered: 0, correct: 0, weeks: [] });
    expect(outcome.result.lightning.from).toBe("2026-09-01");
    expect(outcome.result.lightning.weeks).toEqual([{ weekStart: "2026-10-05", questions: 1 }]);
    expect(outcome.quiz.daily.days).toEqual([{ date: QUIZ_DATE, eligible: 1, submitted: 1 }]);
    expect(outcome.quiz.daily.unreached).toBe(1);
  });
});

describe("雲柱選單題（menu，#612）", () => {
  const grade = (answerKey, response) => asService(async tx =>
    (await tx.query(`SELECT public._lightning_quiz_answer_is_correct('menu', $1::jsonb, $2::jsonb) AS ok`,
      [JSON.stringify(answerKey), JSON.stringify(response)])).rows[0].ok);

  it("數量全對才算對，兩邊數量為 0 的項目都不算", async () => {
    expect(await grade({ I1: 7, I2: 7 }, { I2: 7, I1: 7 })).toBe(true);
    expect(await grade({ I1: 7, I2: 7 }, { I1: 7, I2: 7, I3: 0 })).toBe(true);
    expect(await grade({ I1: 7, I2: 7, I3: 0 }, { I1: 7, I2: 7 })).toBe(true);
    expect(await grade({ I1: 7, I2: 7 }, { I1: 7, I2: 8 })).toBe(false);
    expect(await grade({ I1: 7, I2: 7 }, { I1: 7, I2: 7, I3: 1 })).toBe(false);
    expect(await grade({ I1: 7, I2: 7 }, { I1: 7 })).toBe(false);
  });

  it("壞掉的作答（不是物件、數量是字串）判錯而不是報錯；正解全是 0 也不會被空作答判對", async () => {
    expect(await grade({ I1: 7 }, [7])).toBe(false);
    expect(await grade({ I1: 7 }, { I1: "7" })).toBe(false);
    expect(await grade({}, {})).toBe(false);
  });

  it("其他題型的判分照舊", async () => {
    const other = (type, key, response) => asService(async tx =>
      (await tx.query(`SELECT public._lightning_quiz_answer_is_correct($1, $2::jsonb, $3::jsonb) AS ok`,
        [type, JSON.stringify(key), JSON.stringify(response)])).rows[0].ok);
    expect(await other("multiple", [0, 2], [2, 0])).toBe(true);
    expect(await other("matching", { L1: "R1" }, { L1: "R1" })).toBe(true);
    expect(await other("single", 1, 0)).toBe(false);
  });

  it("題目表接受 menu 題型", async () => {
    await asService(async tx => {
      await tx.query(
        `INSERT INTO public.lightning_quiz_questions (rise_date, rise_time_start, rise_time_end, question_type, payload, answer_key)
         VALUES ('2099-01-05', '07:00', '10:00', 'menu', $1::jsonb, $2::jsonb)`,
        [JSON.stringify({ stem: "每種潔淨的動物帶幾隻？", items: [{ id: "I1", text: "牛" }, { id: "I2", text: "豬" }] }), JSON.stringify({ I1: 7 })]
      );
    });
  });

  it("client 不能直接呼叫判分函式", async () => {
    await expect(as("authenticated", { sub: ids.memberAuth }, tx =>
      tx.query(`SELECT public._lightning_quiz_answer_is_correct('menu', '{}'::jsonb, '{}'::jsonb)`)
    )).rejects.toThrow(/permission denied/);
  });
});

describe("雲柱填空題（fill，#762）", () => {
  const grade = (answerKey, response) => asService(async tx =>
    (await tx.query(`SELECT public._lightning_quiz_answer_is_correct('fill', $1::jsonb, $2::jsonb) AS ok`,
      [JSON.stringify(answerKey), JSON.stringify(response)])).rows[0].ok);
  const normalizeKey = answerKey => asService(async tx =>
    (await tx.query(`SELECT public._lightning_quiz_normalize_answer_key('fill', '{"stem":"x"}'::jsonb, $1::jsonb) AS key`,
      [JSON.stringify(answerKey)])).rows[0].key);

  it("數字答案：空白、全形、千分位、後面接單位都算對；多一位數或小數不算", async () => {
    for (const response of ["630", " 630 ", "６３０", "630舍克勒", "630 舍克勒", "６３０　舍克勒", "630元"]) {
      expect(await grade(["630"], response), response).toBe(true);
    }
    expect(await grade(["1120"], "1,120")).toBe(true);
    for (const response of ["6300", "63", "630.5", "770", "約630", "", "   "]) {
      expect(await grade(["630"], response), response).toBe(false);
    }
  });

  it("文字答案：去空白、英文不分大小寫，任一個可接受答案都算對", async () => {
    expect(await grade(["摩西", "梅瑟"], "梅 瑟")).toBe(true);
    expect(await grade(["Moses"], "ｍｏｓｅｓ")).toBe(true);
    expect(await grade(["摩西"], "摩西五經")).toBe(false);
  });

  it("壞掉的作答（不是字串、太長）判錯而不是報錯", async () => {
    expect(await grade(["630"], 630)).toBe(false);
    expect(await grade(["630"], ["630"])).toBe(false);
    expect(await grade(["630"], "630" + "字".repeat(300))).toBe(false);
    expect(await grade([], "630")).toBe(false);
  });

  it("更正答案的正解檢查：去前後空白、空字串和重複，至少一個", async () => {
    expect(await normalizeKey([" 630 ", "", "630", "630舍克勒"])).toEqual(["630", "630舍克勒"]);
    await expect(normalizeKey([])).rejects.toThrow(/lightning_quiz_invalid_answer_key/);
    await expect(normalizeKey(["", " "])).rejects.toThrow(/lightning_quiz_invalid_answer_key/);
    await expect(normalizeKey([630])).rejects.toThrow(/lightning_quiz_invalid_answer_key/);
    await expect(normalizeKey("630")).rejects.toThrow(/lightning_quiz_invalid_answer_key/);
  });

  it("題目表接受 fill 題型，其他題型判分照舊", async () => {
    await asService(async tx => {
      await tx.query(
        `INSERT INTO public.lightning_quiz_questions (rise_date, rise_time_start, rise_time_end, question_type, payload, answer_key)
         VALUES ('2099-01-07', '07:00', '10:00', 'fill', $1::jsonb, $2::jsonb)`,
        [JSON.stringify({ stem: "這 7 年小明的資產累積為多少？" }), JSON.stringify(["630"])]
      );
      const other = async (type, key, response) => (await tx.query(
        `SELECT public._lightning_quiz_answer_is_correct($1, $2::jsonb, $3::jsonb) AS ok`,
        [type, JSON.stringify(key), JSON.stringify(response)])).rows[0].ok;
      expect(await other("multiple", [0, 2], [2, 0])).toBe(true);
      expect(await other("menu", { I1: 7 }, { I1: 7 })).toBe(true);
      expect(await other("single", 1, 0)).toBe(false);
    });
  });

  it("client 不能直接呼叫填空的比對函式", async () => {
    await expect(as("authenticated", { sub: ids.memberAuth }, tx =>
      tx.query(`SELECT public._lightning_quiz_fill_matches('["630"]'::jsonb, '"630"'::jsonb)`)
    )).rejects.toThrow(/permission denied/);
  });
});

describe("雲柱得獎與兌換總覽（#614）", () => {
  // 公布名單（寫 lightning_quiz_week_rankings）時 trigger 自動發券：9/21 那週 member 得 2 次、other 1 次，
  // 9/28 那週 member 1 次。
  const publish = (tx, weekStart, days) => tx.query(
    `INSERT INTO public.lightning_quiz_week_rankings (week_start, entries, display_days, display_until)
     VALUES ($1::date, $2::jsonb, 1, $1::date + 7)
     ON CONFLICT (week_start) DO UPDATE SET entries = EXCLUDED.entries`,
    [weekStart, JSON.stringify(days.map(([riseDate, winners]) => ({
      riseDate,
      winners: winners.map((userId, index) => ({ rank: index + 1, userId, name: "得獎者", pastoralZone: "牧區 A-1", elapsedMs: 4000 + index }))
    })))]
  );
  const seedVouchers = async tx => {
    await publish(tx, "2026-09-21", [["2026-09-21", [ids.member, ids.other]], ["2026-09-23", [ids.member]]]);
    await publish(tx, "2026-09-28", [["2026-09-28", [ids.member]]]);
    const { rows } = await tx.query(
      `SELECT id, user_id, rise_date::text AS rise_date, expires_on::text AS expires_on FROM public.lightning_quiz_vouchers ORDER BY rise_date, rank`
    );
    return rows;
  };
  const plusDays = async (tx, days) => (await tx.query(
    `SELECT ((NOW() AT TIME ZONE 'Asia/Taipei')::date + $1::int)::text AS d`, [days]
  )).rows[0].d;
  const setExpiry = (tx, voucherIds, expiresOn, actorId) => tx.query(
    `SELECT public.admin_set_lightning_quiz_vouchers_expiry($1::uuid[], $2::date, $3) AS result`,
    [voucherIds, expiresOn, actorId]
  );

  it("改期限只有管理員能做；client 不能直接呼叫（只給 service_role）", async () => {
    await expect(asService(async tx => {
      const [voucher] = await seedVouchers(tx);
      await setExpiry(tx, [voucher.id], await plusDays(tx, 10), ids.member);
    })).rejects.toThrow(/lightning_quiz_admin_required/);
    await expect(as("authenticated", { sub: ids.adminAuth }, tx =>
      tx.query(`SELECT public.admin_set_lightning_quiz_vouchers_expiry(ARRAY[]::uuid[], CURRENT_DATE, NULL)`)
    )).rejects.toThrow(/permission denied/);
  });

  it("只改未兌換、未作廢的；過期的延長後變回可使用，跳過的張數照實回傳", async () => {
    const outcome = await asService(async tx => {
      const [expired, redeemed, voided, available] = await seedVouchers(tx);
      await tx.query(`UPDATE public.lightning_quiz_vouchers SET expires_on = (NOW() AT TIME ZONE 'Asia/Taipei')::date - 1 WHERE id = $1`, [expired.id]);
      await tx.query(`UPDATE public.lightning_quiz_vouchers SET redeemed_at = now(), redeemed_via = 'self' WHERE id = $1`, [redeemed.id]);
      await tx.query(`UPDATE public.lightning_quiz_vouchers SET voided_at = now() WHERE id = $1`, [voided.id]);
      const newDate = await plusDays(tx, 40);
      const { rows: [{ result }] } = await setExpiry(tx, [expired.id, redeemed.id, voided.id, available.id, expired.id], newDate, ids.admin);
      const { rows } = await tx.query(`SELECT id, expires_on::text AS expires_on FROM public.lightning_quiz_vouchers`);
      const { rows: [{ list }] } = await tx.query(`SELECT public.admin_list_lightning_quiz_vouchers(NULL, $1) AS list`, [ids.admin]);
      return { result, newDate, before: { expired, redeemed, voided, available }, after: Object.fromEntries(rows.map(r => [r.id, r.expires_on])), list };
    });
    // 重複的 id 只算一次
    expect(outcome.result).toEqual({ expiresOn: outcome.newDate, updated: 2, skipped: 2 });
    expect(outcome.after[outcome.before.expired.id]).toBe(outcome.newDate);
    expect(outcome.after[outcome.before.available.id]).toBe(outcome.newDate);
    expect(outcome.after[outcome.before.redeemed.id]).toBe(outcome.before.redeemed.expires_on);
    expect(outcome.after[outcome.before.voided.id]).toBe(outcome.before.voided.expires_on);
    const listed = Object.fromEntries(outcome.list.vouchers.map(v => [v.id, v]));
    expect(listed[outcome.before.expired.id]).toMatchObject({ status: "available", userId: ids.member });
  });

  it("新日期要在今天到一年內；沒選券也擋", async () => {
    await expect(asService(async tx => {
      const [voucher] = await seedVouchers(tx);
      await setExpiry(tx, [voucher.id], await plusDays(tx, -1), ids.admin);
    })).rejects.toThrow(/lightning_quiz_voucher_invalid_expiry/);
    await expect(asService(async tx => {
      const [voucher] = await seedVouchers(tx);
      await setExpiry(tx, [voucher.id], await plusDays(tx, 366), ids.admin);
    })).rejects.toThrow(/lightning_quiz_voucher_invalid_expiry/);
    await expect(asService(tx => setExpiry(tx, [], "2026-12-31", ids.admin))).rejects.toThrow(/lightning_quiz_voucher_invalid/);
    const ok = await asService(async tx => {
      const [first, second] = await seedVouchers(tx);
      const today = await plusDays(tx, 0);
      const lastDay = await plusDays(tx, 365);
      return [(await setExpiry(tx, [first.id], today, ids.admin)).rows[0].result.updated,
        (await setExpiry(tx, [second.id], lastDay, ids.admin)).rows[0].result.updated];
    });
    expect(ok).toEqual([1, 1]);
  });

  it("重新公布名單不會蓋掉改過的期限", async () => {
    const outcome = await asService(async tx => {
      const [voucher] = await seedVouchers(tx);
      const newDate = await plusDays(tx, 100);
      await setExpiry(tx, [voucher.id], newDate, ids.admin);
      await publish(tx, "2026-09-21", [["2026-09-21", [ids.member, ids.other]], ["2026-09-23", [ids.member]]]);
      const { rows: [row] } = await tx.query(`SELECT expires_on::text AS expires_on, voided_at FROM public.lightning_quiz_vouchers WHERE id = $1`, [voucher.id]);
      return { newDate, row };
    });
    expect(outcome.row).toEqual({ expires_on: outcome.newDate, voided_at: null });
  });

  it("候選名單的 priorWins 只算這週以前、沒有作廢的券", async () => {
    const candidatesOf = async (tx, weekStart) => {
      const { rows: [{ result }] } = await tx.query(
        `SELECT public.admin_get_lightning_quiz_week_ranking($1::date, $2) AS result`, [weekStart, ids.admin]
      );
      return Object.fromEntries(result.days.flatMap(day => day.candidates).map(c => [c.userId, c.priorWins]));
    };
    const outcome = await asService(async tx => {
      const vouchers = await seedVouchers(tx);
      const question = async riseDate => (await tx.query(
        `INSERT INTO public.lightning_quiz_questions (rise_date, rise_time_start, rise_time_end, question_type, payload, answer_key, status)
         VALUES ($1, '07:00', '10:00', 'single', $2::jsonb, '0'::jsonb, 'published') RETURNING id`,
        [riseDate, JSON.stringify({ prompt: "題目", options: ["甲", "乙"] })]
      )).rows[0].id;
      const correct = (questionId, userId, ms) => tx.query(
        `INSERT INTO public.lightning_quiz_attempts (question_id, user_id, completed_at, elapsed_ms, response, is_correct)
         VALUES ($1, $2, now(), $3, '0'::jsonb, TRUE)`, [questionId, userId, ms]
      );
      const q28 = await question("2026-09-28");
      await correct(q28, ids.member, 3000);
      await correct(q28, ids.other, 3500);
      const q21 = await question("2026-09-21");
      await correct(q21, ids.member, 3000);
      const later = await candidatesOf(tx, "2026-09-28");
      const earlier = await candidatesOf(tx, "2026-09-21");
      // member 9/21 的券作廢後少算一次
      await tx.query(`UPDATE public.lightning_quiz_vouchers SET voided_at = now() WHERE id = $1`, [vouchers[0].id]);
      const afterVoid = await candidatesOf(tx, "2026-09-28");
      return { later, earlier, afterVoid };
    });
    expect(outcome.later).toEqual({ [ids.member]: 2, [ids.other]: 1 });
    // 之後的週（9/28）不算進 9/21 那週的「之前」
    expect(outcome.earlier).toEqual({ [ids.member]: 0 });
    expect(outcome.afterVoid[ids.member]).toBe(1);
  });
});

describe("雲柱同一天多題（#718 hotfix）", () => {
  const draft = async (tx, riseDate, start, end) => (await tx.query(
    `INSERT INTO public.lightning_quiz_questions (rise_date, rise_time_start, rise_time_end, question_type, payload, answer_key, status)
     VALUES ($1, $2::time, $3::time, 'single', $4::jsonb, '0'::jsonb, 'draft') RETURNING id`,
    [riseDate, start, end, JSON.stringify({ stem: `${start} 題`, options: ["甲", "乙"] })]
  )).rows[0].id;
  const publish = (tx, id) => tx.query(
    `SELECT public.admin_set_lightning_quiz_status($1, 'published', $2) AS result`, [id, ids.admin]
  );

  it("同一天同一時段可以排好幾題", async () => {
    const published = await asService(async tx => {
      await publish(tx, await draft(tx, "2099-01-05", "11:00", "14:00"));
      await publish(tx, await draft(tx, "2099-01-05", "11:00", "14:00"));
      const noon = await draft(tx, "2099-01-05", "07:00", "10:00");
      await publish(tx, noon);
      // 已排程的題目改到跟別題同一時段也可以
      await tx.query(
        `SELECT public.admin_upsert_lightning_quiz_question($1, '2099-01-05', '11:00', '14:00', 'single', $2::jsonb, '0'::jsonb, NULL, $3)`,
        [noon, JSON.stringify({ stem: "改時間", options: ["甲", "乙"] }), ids.admin]
      );
      return (await tx.query(
        `SELECT count(*)::int AS n FROM public.lightning_quiz_questions
         WHERE rise_date = '2099-01-05' AND status = 'published' AND rise_time_start = '11:00'`
      )).rows[0].n;
    });
    expect(published).toBe(3);
  });

  it("首頁先給作答中、再給還沒答的題；都答完顯示已答；都結束就 hidden", async () => {
    const outcome = await asService(async tx => {
      const { rows: [clock] } = await tx.query(
        `SELECT (NOW() AT TIME ZONE 'Asia/Taipei')::date::text AS today,
                ((NOW() AT TIME ZONE 'Asia/Taipei')::time - interval '2 minutes')::time::text AS ended_at,
                (NOW() AT TIME ZONE 'Asia/Taipei')::time < '00:05' AS too_early,
                (NOW() AT TIME ZONE 'Asia/Taipei')::time > '23:55' AS too_late`
      );
      if (clock.too_early || clock.too_late) return null; // 接近午夜排不出「開放中」的時段
      const today = async () => (await tx.query(`SELECT public.get_todays_lightning_quiz($1) AS r`, [ids.member])).rows[0].r;
      const attempt = (questionId, done) => tx.query(
        `INSERT INTO public.lightning_quiz_attempts (question_id, user_id, completed_at, elapsed_ms, response, is_correct)
         VALUES ($1, $2, ${done ? "now(), 3000, '0'::jsonb, TRUE" : "NULL, NULL, NULL, NULL"})`, [questionId, ids.member]
      );
      const first = await draft(tx, clock.today, "00:00", "23:59:59");
      const second = await draft(tx, clock.today, "00:00", "23:59:59");
      await tx.query(`UPDATE public.lightning_quiz_questions SET created_at = created_at + interval '1 second' WHERE id = $1`, [second]);
      await tx.query(`UPDATE public.lightning_quiz_questions SET status = 'published' WHERE id IN ($1, $2)`, [first, second]);
      const fresh = await today();
      await attempt(second, false);
      const inProgress = await today();
      await tx.query(`DELETE FROM public.lightning_quiz_attempts WHERE question_id = $1`, [second]);
      await attempt(first, true);
      const afterFirst = await today();
      await attempt(second, true);
      const afterBoth = await today();
      await tx.query(`UPDATE public.lightning_quiz_questions SET rise_time_end = $1::time WHERE id IN ($2, $3)`, [clock.ended_at, first, second]);
      const allEnded = await today();
      return { first, second, fresh, inProgress, afterFirst, afterBoth, allEnded };
    });
    if (!outcome) return;
    expect(outcome.fresh).toMatchObject({ status: "available", questionId: outcome.first });
    expect(outcome.inProgress).toMatchObject({ status: "in_progress", questionId: outcome.second });
    expect(outcome.afterFirst).toMatchObject({ status: "available", questionId: outcome.second });
    expect(outcome.afterBoth).toMatchObject({ status: "answered" });
    expect(outcome.allEnded).toEqual({ status: "hidden" });
  });

  it("items 列出今天每一題的狀態，依開始時間排序；還沒開始的只給時段、不給題目（#718）", async () => {
    const outcome = await asService(async tx => {
      const { rows: [clock] } = await tx.query(
        `SELECT (NOW() AT TIME ZONE 'Asia/Taipei')::date::text AS today,
                ((NOW() AT TIME ZONE 'Asia/Taipei')::time + interval '1 minute')::time::text AS later,
                (NOW() AT TIME ZONE 'Asia/Taipei')::time < '00:05' AS too_early,
                (NOW() AT TIME ZONE 'Asia/Taipei')::time > '23:55' AS too_late`
      );
      if (clock.too_early || clock.too_late) return null;
      const today = async () => (await tx.query(`SELECT public.get_todays_lightning_quiz($1) AS r`, [ids.member])).rows[0].r;
      const first = await draft(tx, clock.today, "00:00", "23:59:59");
      const second = await draft(tx, clock.today, "00:01", "23:59:59");
      const notYet = await draft(tx, clock.today, clock.later, "23:59:59");
      await tx.query(`UPDATE public.lightning_quiz_questions SET status = 'published' WHERE id IN ($1, $2, $3)`, [first, second, notYet]);
      await tx.query(
        `INSERT INTO public.lightning_quiz_attempts (question_id, user_id, completed_at, elapsed_ms, response, is_correct)
         VALUES ($1, $2, now(), 3000, '0'::jsonb, TRUE)`, [first, ids.member]
      );
      return { first, second, notYet, result: await today() };
    });
    if (!outcome) return;
    expect(outcome.result).toMatchObject({ status: "available", questionId: outcome.second });
    expect(outcome.result.items.map(item => [item.questionId, item.status])).toEqual([
      [outcome.first, "answered"],
      [outcome.second, "available"],
      [outcome.notYet, "upcoming"]
    ]);
    const upcoming = outcome.result.items[2];
    expect(upcoming.secondsUntilStart).toBeGreaterThan(0);
    expect(upcoming.riseTimeStart).toBeTruthy();
    // 還沒開始的不給題目；答案不會出現在 items 裡
    expect(upcoming).not.toHaveProperty("payload");
    expect(JSON.stringify(outcome.result.items)).not.toContain("answerKey");
  });
});

describe("雲柱一天多題：上限、前三名與兌換券以題目為單位（#718）", () => {
  const payload = stem => JSON.stringify({ stem, options: ["甲", "乙"] });
  const insertQuestion = async (tx, riseDate, start, end, status = "published", createdOffsetSec = 0) => (await tx.query(
    `INSERT INTO public.lightning_quiz_questions (rise_date, rise_time_start, rise_time_end, question_type, payload, answer_key, status, created_at)
     VALUES ($1, $2::time, $3::time, 'single', $4::jsonb, '0'::jsonb, $5, now() + make_interval(secs => $6))
     RETURNING id`,
    [riseDate, start, end, payload(`${riseDate} ${start}`), status, createdOffsetSec]
  )).rows[0].id;
  const upsert = (tx, id, riseDate) => tx.query(
    `SELECT public.admin_upsert_lightning_quiz_question($1, $2::date, '11:00', '14:00', 'single', $3::jsonb, '0'::jsonb, NULL, $4) AS r`,
    [id, riseDate, payload(`upsert ${riseDate}`), ids.admin]
  );
  const importItems = (tx, items) => tx.query(
    `SELECT public.admin_import_lightning_quiz_questions($1::jsonb, FALSE, $2) AS r`,
    [JSON.stringify(items.map(([riseDate, start]) => ({
      riseDate, riseTimeStart: start, riseTimeEnd: "23:00", questionType: "single",
      payload: { stem: `匯入 ${riseDate} ${start}`, options: ["甲", "乙"] }, answerKey: 0
    }))), ids.admin]
  );

  it("一天最多 5 題：第 6 題新增、改日期、匯入都擋下", async () => {
    const outcome = await asService(async tx => {
      for (let i = 0; i < 4; i += 1) await upsert(tx, null, "2099-02-02");
      // 匯入同一天第 5 題可以（同一批可以有同一天）
      await importItems(tx, [["2099-02-02", "15:00"], ["2099-02-03", "15:00"], ["2099-02-03", "16:00"]]);
      const counts = (await tx.query(
        `SELECT rise_date::text AS d, count(*)::int AS n FROM public.lightning_quiz_questions
         WHERE rise_date IN ('2099-02-02', '2099-02-03') GROUP BY rise_date ORDER BY rise_date`
      )).rows;
      // 同一天的題目原地改內容不受上限影響
      const sameDay = (await tx.query(`SELECT id FROM public.lightning_quiz_questions WHERE rise_date = '2099-02-02' LIMIT 1`)).rows[0].id;
      await upsert(tx, sameDay, "2099-02-02");
      return counts;
    });
    expect(outcome).toEqual([{ d: "2099-02-02", n: 5 }, { d: "2099-02-03", n: 2 }]);

    const full = async tx => { for (let i = 0; i < 5; i += 1) await upsert(tx, null, "2099-02-02"); };
    await expect(asService(async tx => { await full(tx); await upsert(tx, null, "2099-02-02"); }))
      .rejects.toThrow(/lightning_quiz_day_full/);
    await expect(asService(async tx => {
      await full(tx);
      const { rows: [{ r }] } = await upsert(tx, null, "2099-02-04");
      await upsert(tx, r.id, "2099-02-02");
    })).rejects.toThrow(/lightning_quiz_day_full/);
    await expect(asService(async tx => {
      await importItems(tx, [1, 2, 3, 4, 5, 6].map(n => ["2099-02-05", `1${n}:00`]));
    })).rejects.toThrow(/lightning_quiz_day_full:2099-02-05/);
  });

  it("首頁 items：已結束的題目標 ended，帶自己的結果，不給題目", async () => {
    const outcome = await asService(async tx => {
      const { rows: [clock] } = await tx.query(
        `SELECT (NOW() AT TIME ZONE 'Asia/Taipei')::date::text AS today,
                ((NOW() AT TIME ZONE 'Asia/Taipei')::time - interval '2 minutes')::time::text AS ended_at,
                (NOW() AT TIME ZONE 'Asia/Taipei')::time < '00:05' AS too_early,
                (NOW() AT TIME ZONE 'Asia/Taipei')::time > '23:55' AS too_late`
      );
      if (clock.too_early || clock.too_late) return null;
      const ended = await insertQuestion(tx, clock.today, "00:00", clock.ended_at);
      const live = await insertQuestion(tx, clock.today, "00:01", "23:59:59");
      await tx.query(
        `INSERT INTO public.lightning_quiz_attempts (question_id, user_id, completed_at, elapsed_ms, response, is_correct)
         VALUES ($1, $2, now(), 4200, '1'::jsonb, FALSE)`, [ended, ids.member]
      );
      const { rows: [{ r }] } = await tx.query(`SELECT public.get_todays_lightning_quiz($1) AS r`, [ids.member]);
      return { ended, live, r };
    });
    if (!outcome) return;
    expect(outcome.r).toMatchObject({ status: "available", questionId: outcome.live });
    expect(outcome.r.items.map(item => [item.questionId, item.status])).toEqual([
      [outcome.ended, "ended"],
      [outcome.live, "available"]
    ]);
    expect(outcome.r.items[0]).toMatchObject({ result: "wrong", elapsedMs: 4200 });
    expect(outcome.r.items[0]).not.toHaveProperty("payload");
  });

  // 2026-08-31（週一）那週：週三兩題（11:00 先、19:00 後；晚上那題先建立），member 兩題都最快答對。
  const WEEK = "2026-08-31";
  const seedWeek = async tx => {
    const evening = await insertQuestion(tx, "2026-09-02", "19:00", "22:00");
    const morning = await insertQuestion(tx, "2026-09-02", "11:00", "14:00", "published", 1);
    const correct = (questionId, userId, ms) => tx.query(
      `INSERT INTO public.lightning_quiz_attempts (question_id, user_id, completed_at, elapsed_ms, response, is_correct)
       VALUES ($1, $2, now(), $3, '0'::jsonb, TRUE)`, [questionId, userId, ms]
    );
    for (const q of [morning, evening]) {
      await correct(q, ids.member, 3000);
      await correct(q, ids.other, 4000);
    }
    return { morning, evening };
  };
  const publishWeek = async (tx, excluded) => (await tx.query(
    `SELECT public.admin_publish_lightning_quiz_week_ranking($1::date, $2::jsonb, 3, $3) AS r`,
    [WEEK, JSON.stringify(excluded), ids.admin]
  )).rows[0].r;
  const vouchersOf = async tx => (await tx.query(
    `SELECT question_id, user_id, rank, voided_at IS NOT NULL AS voided FROM public.lightning_quiz_vouchers
     WHERE week_start = $1::date ORDER BY question_id, rank`, [WEEK]
  )).rows;

  it("候選名單同一天依開始時間排，帶第幾題；排除名單以題目為單位", async () => {
    const outcome = await asService(async tx => {
      const { morning, evening } = await seedWeek(tx);
      const { rows: [{ r: admin }] } = await tx.query(
        `SELECT public.admin_get_lightning_quiz_week_ranking($1::date, $2) AS r`, [WEEK, ids.admin]
      );
      const published = await publishWeek(tx, { [morning]: [ids.member] });
      const { rows: [{ r: home }] } = await tx.query(`SELECT public.get_lightning_quiz_week_ranking($1) AS r`, [ids.other]);
      return { morning, evening, admin, published, home, vouchers: await vouchersOf(tx) };
    });
    expect(outcome.admin.days.map(d => [d.questionId, d.questionNumber, d.questionCount])).toEqual([
      [outcome.morning, 1, 2],
      [outcome.evening, 2, 2]
    ]);
    // 排除只影響早上那題：早上 other 遞補第一名，晚上 member 照樣第一名
    const winners = Object.fromEntries(outcome.published.entries.map(e => [e.questionId, e.winners.map(w => w.userId)]));
    expect(winners[outcome.morning]).toEqual([ids.other]);
    expect(winners[outcome.evening]).toEqual([ids.member, ids.other]);
    expect(outcome.published.excluded).toEqual({ [outcome.morning]: [ids.member], [outcome.evening]: [] });
    expect(outcome.home.days.map(d => [d.questionId, d.questionNumber, d.questionCount, d.winners.length])).toEqual([
      [outcome.morning, 1, 2, 1],
      [outcome.evening, 2, 2, 2]
    ]);
    // 每題前三名各自發券：member 只有晚上那張，other 兩張
    const byUser = user => outcome.vouchers.filter(v => v.user_id === user && !v.voided).map(v => v.question_id).sort();
    expect(byUser(ids.member)).toEqual([outcome.evening]);
    expect(byUser(ids.other)).toEqual([outcome.morning, outcome.evening].sort());
  });

  it("舊版後台送以日期為 key 的排除名單：套用到那天每一題", async () => {
    const outcome = await asService(async tx => {
      const { morning, evening } = await seedWeek(tx);
      const published = await publishWeek(tx, { "2026-09-02": [ids.member] });
      return { morning, evening, published };
    });
    expect(outcome.published.excluded).toEqual({ [outcome.morning]: [ids.member], [outcome.evening]: [ids.member] });
    expect(outcome.published.entries.every(e => e.winners.length === 1)).toBe(true);
  });

  it("同一人同一天兩題都得獎拿兩張券；重新公布排除其中一題只作廢那一張", async () => {
    const outcome = await asService(async tx => {
      const { morning, evening } = await seedWeek(tx);
      await publishWeek(tx, {});
      const first = await vouchersOf(tx);
      await publishWeek(tx, { [evening]: [ids.member] });
      const second = await vouchersOf(tx);
      return { morning, evening, first, second };
    });
    const memberVouchers = list => Object.fromEntries(list.filter(v => v.user_id === ids.member).map(v => [v.question_id, v.voided]));
    expect(memberVouchers(outcome.first)).toEqual({ [outcome.morning]: false, [outcome.evening]: false });
    expect(memberVouchers(outcome.second)).toEqual({ [outcome.morning]: false, [outcome.evening]: true });
  });

  it("兌換券帶題目，同一天多題時帶第幾題", async () => {
    const vouchers = await asService(async tx => {
      await seedWeek(tx);
      await publishWeek(tx, {});
      return (await tx.query(`SELECT public.get_my_lightning_quiz_vouchers($1) AS r`, [ids.member])).rows[0].r.vouchers;
    });
    expect(vouchers.map(v => [v.questionNumber, v.questionCount]).sort()).toEqual([[1, 2], [2, 2]]);
    expect(vouchers.every(v => v.questionId)).toBe(true);
  });
});

describe("雲柱更正正解（admin_set_lightning_quiz_answer_key，#616）", () => {
  // 已結束、已排程的單選題，原正解 0。member 答 1（錯）、other 答 0（對）、admin 開始了還沒送出。
  const seedQuestion = async (tx, { type = "single", payload, answerKey = 0, riseDate = "2026-09-30", status = "published" } = {}) => {
    const { rows: [{ id }] } = await tx.query(
      `INSERT INTO public.lightning_quiz_questions (rise_date, rise_time_start, rise_time_end, question_type, payload, answer_key, explanation, status)
       VALUES ($1, '07:00', '10:00', $2, $3::jsonb, $4::jsonb, '原詳解', $5) RETURNING id`,
      [riseDate, type, JSON.stringify(payload || { stem: "題目", options: ["甲", "乙", "丙"] }), JSON.stringify(answerKey), status]
    );
    return id;
  };
  const attempt = (tx, questionId, userId, response, isCorrect) => tx.query(
    response === null
      ? `INSERT INTO public.lightning_quiz_attempts (question_id, user_id) VALUES ($1, $2)`
      : `INSERT INTO public.lightning_quiz_attempts (question_id, user_id, completed_at, elapsed_ms, response, is_correct)
         VALUES ($1, $2, now(), 4000, $3::jsonb, $4)`,
    response === null ? [questionId, userId] : [questionId, userId, JSON.stringify(response), isCorrect]
  );
  const seedAnswered = async tx => {
    const questionId = await seedQuestion(tx);
    await attempt(tx, questionId, ids.member, 1, false);
    await attempt(tx, questionId, ids.other, 0, true);
    await attempt(tx, questionId, ids.admin, null, null);
    return questionId;
  };
  const correct = (tx, questionId, answerKey, actorId, explanation = null) => tx.query(
    `SELECT public.admin_set_lightning_quiz_answer_key($1, $2::jsonb, $3, $4) AS result`,
    [questionId, JSON.stringify(answerKey), explanation, actorId]
  ).then(({ rows: [{ result }] }) => result);
  const attemptsOf = async (tx, questionId) => Object.fromEntries((await tx.query(
    `SELECT user_id, is_correct, elapsed_ms FROM public.lightning_quiz_attempts WHERE question_id = $1`, [questionId]
  )).rows.map(row => [row.user_id, row]));

  it("只有系統管理員能更正；client 不能直接呼叫（只給 service_role）", async () => {
    await expect(asService(async tx => correct(tx, await seedAnswered(tx), 1, ids.member)))
      .rejects.toThrow(/lightning_quiz_admin_required/);
    await expect(as("authenticated", { sub: ids.adminAuth }, tx =>
      tx.query(`SELECT public.admin_set_lightning_quiz_answer_key(gen_random_uuid(), '1'::jsonb, NULL, NULL)`)
    )).rejects.toThrow(/permission denied/);
    await expect(as("anon", {}, tx =>
      tx.query(`SELECT public.admin_set_lightning_quiz_answer_key(gen_random_uuid(), '1'::jsonb, NULL, NULL)`)
    )).rejects.toThrow(/permission denied/);
  });

  it("更正後已送出的作答重新判對錯，秒數不動，記下最早的原始正解", async () => {
    const outcome = await asService(async tx => {
      const questionId = await seedAnswered(tx);
      const first = await correct(tx, questionId, 1, ids.admin);
      const afterFirst = await attemptsOf(tx, questionId);
      const second = await correct(tx, questionId, 2, ids.admin);
      const afterSecond = await attemptsOf(tx, questionId);
      const { rows: [question] } = await tx.query(
        `SELECT answer_key, explanation, original_answer_key, answer_corrected_by, answer_corrected_at IS NOT NULL AS corrected
         FROM public.lightning_quiz_questions WHERE id = $1`, [questionId]
      );
      return { first, afterFirst, second, afterSecond, question };
    });
    expect(outcome.first).toMatchObject({
      changed: true, answerChanged: true, explanationChanged: false, previousAnswer: 0, answerKey: 1,
      attemptsRescored: 2, becameCorrect: 1, becameWrong: 1, weekStart: "2026-09-28", weekRankingPublished: false
    });
    expect(outcome.afterFirst[ids.member]).toMatchObject({ is_correct: true, elapsed_ms: 4000 });
    expect(outcome.afterFirst[ids.other].is_correct).toBe(false);
    // 還沒送出的作答不動
    expect(outcome.afterFirst[ids.admin].is_correct).toBe(null);
    expect(outcome.second).toMatchObject({ previousAnswer: 1, answerKey: 2, becameCorrect: 0, becameWrong: 1 });
    expect(outcome.afterSecond[ids.member].is_correct).toBe(false);
    expect(outcome.question).toMatchObject({
      answer_key: 2, explanation: "原詳解", original_answer_key: 0, answer_corrected_by: ids.admin, corrected: true
    });
  });

  it("只改詳解：不重判、不標已更正；什麼都沒變就回 changed false", async () => {
    const outcome = await asService(async tx => {
      const questionId = await seedAnswered(tx);
      const same = await correct(tx, questionId, 0, ids.admin);
      const onlyExplanation = await correct(tx, questionId, 0, ids.admin, "  新詳解 ");
      const { rows: [question] } = await tx.query(
        `SELECT explanation, answer_corrected_at, original_answer_key FROM public.lightning_quiz_questions WHERE id = $1`, [questionId]
      );
      return { same, onlyExplanation, question, attempts: await attemptsOf(tx, questionId) };
    });
    expect(outcome.same).toMatchObject({ changed: false, attemptsRescored: 0 });
    expect(outcome.onlyExplanation).toMatchObject({ changed: true, answerChanged: false, explanationChanged: true, attemptsRescored: 0 });
    expect(outcome.question).toEqual({ explanation: "新詳解", answer_corrected_at: null, original_answer_key: null });
    expect(outcome.attempts[ids.member].is_correct).toBe(false);
  });

  it("草稿不走更正（照原本的編輯）；找不到題目回 not_found", async () => {
    await expect(asService(async tx => correct(tx, await seedQuestion(tx, { status: "draft" }), 1, ids.admin)))
      .rejects.toThrow(/lightning_quiz_correction_not_published/);
    await expect(asService(tx => correct(tx, "70000000-0000-4000-8000-000000000001", 1, ids.admin)))
      .rejects.toThrow(/lightning_quiz_not_found/);
  });

  it("新正解要符合題型和題目內容", async () => {
    const reject = (options, answerKey) => expect(asService(async tx => correct(tx, await seedQuestion(tx, options), answerKey, ids.admin)))
      .rejects.toThrow(/lightning_quiz_invalid_answer_key/);
    await reject({}, 3);
    await reject({}, true);
    await reject({}, [0]);
    await reject({ type: "truefalse", payload: { stem: "對嗎" }, answerKey: true }, 1);
    await reject({ type: "multiple", answerKey: [0, 1] }, []);
    await reject({ type: "multiple", answerKey: [0, 1] }, [0, 0]);
    await reject({ type: "multiple", answerKey: [0, 1] }, [0, 5]);
    const matching = { stem: "配對", left: [{ id: "L1", text: "甲" }, { id: "L2", text: "乙" }], right: [{ id: "R1", text: "一" }, { id: "R2", text: "二" }] };
    await reject({ type: "matching", payload: matching, answerKey: { L1: "R1", L2: "R2" } }, { L1: "R1" });
    await reject({ type: "matching", payload: matching, answerKey: { L1: "R1", L2: "R2" } }, { L1: "R1", L2: "R9" });
    // 左右一樣多：一對一，不能兩條線連到同一個右邊
    await reject({ type: "matching", payload: matching, answerKey: { L1: "R1", L2: "R2" } }, { L1: "R1", L2: "R1" });
    const ordering = { stem: "排序", items: [{ id: "A", text: "甲" }, { id: "B", text: "乙" }, { id: "C", text: "丙" }] };
    await reject({ type: "ordering", payload: ordering, answerKey: ["A", "B", "C"] }, ["A", "B"]);
    await reject({ type: "ordering", payload: ordering, answerKey: ["A", "B", "C"] }, ["A", "A", "C"]);
    const menu = { stem: "點餐", items: [{ id: "I1", text: "麵包" }, { id: "I2", text: "魚" }] };
    await reject({ type: "menu", payload: menu, answerKey: { I1: 5 } }, { I1: 0 });
    await reject({ type: "menu", payload: menu, answerKey: { I1: 5 } }, { I9: 1 });
    await reject({ type: "menu", payload: menu, answerKey: { I1: 5 } }, { I1: 21 });
    await reject({ type: "menu", payload: menu, answerKey: { I1: 5 } }, { I1: 1.5 });
  });

  it("各題型都能更正並重判：多選存成排序過的、選單去掉 0、多對一配對可以重複連", async () => {
    const outcome = await asService(async tx => {
      const multiple = await seedQuestion(tx, { type: "multiple", answerKey: [0, 1], riseDate: "2026-09-29" });
      await attempt(tx, multiple, ids.member, [2, 0], false);
      const multipleResult = await correct(tx, multiple, [2, 0], ids.admin);
      const manyToOne = await seedQuestion(tx, {
        type: "matching", riseDate: "2026-09-27",
        payload: { stem: "配對", left: [{ id: "L1", text: "甲" }, { id: "L2", text: "乙" }], right: [{ id: "R1", text: "一" }] },
        answerKey: { L1: "R1", L2: "R1" }
      });
      const matchingResult = await correct(tx, manyToOne, { L1: "R1", L2: "R1" }, ids.admin, "多對一");
      const menu = await seedQuestion(tx, {
        type: "menu", riseDate: "2026-09-26",
        payload: { stem: "點餐", items: [{ id: "I1", text: "麵包" }, { id: "I2", text: "魚" }] }, answerKey: { I1: 5 }
      });
      await attempt(tx, menu, ids.member, { I1: 5, I2: 2 }, false);
      const menuResult = await correct(tx, menu, { I1: 5, I2: 2 }, ids.admin);
      const ordering = await seedQuestion(tx, {
        type: "ordering", riseDate: "2026-09-25",
        payload: { stem: "排序", items: [{ id: "A", text: "甲" }, { id: "B", text: "乙" }] }, answerKey: ["A", "B"]
      });
      await attempt(tx, ordering, ids.member, ["B", "A"], false);
      const orderingResult = await correct(tx, ordering, ["B", "A"], ids.admin);
      const truefalse = await seedQuestion(tx, { type: "truefalse", riseDate: "2026-09-24", payload: { stem: "對嗎" }, answerKey: true });
      await attempt(tx, truefalse, ids.member, true, true);
      const truefalseResult = await correct(tx, truefalse, false, ids.admin);
      return { multipleResult, matchingResult, menuResult, orderingResult, truefalseResult };
    });
    expect(outcome.multipleResult).toMatchObject({ answerKey: [0, 2], becameCorrect: 1 });
    expect(outcome.matchingResult).toMatchObject({ answerChanged: false, explanationChanged: true });
    expect(outcome.menuResult).toMatchObject({ answerKey: { I1: 5, I2: 2 }, becameCorrect: 1 });
    expect(outcome.orderingResult).toMatchObject({ becameCorrect: 1 });
    expect(outcome.truefalseResult).toMatchObject({ becameWrong: 1 });
  });

  it("選單題的正解去掉數量 0 的項目", async () => {
    const result = await asService(async tx => {
      const menu = await seedQuestion(tx, {
        type: "menu", payload: { stem: "點餐", items: [{ id: "I1", text: "麵包" }, { id: "I2", text: "魚" }] }, answerKey: { I1: 5 }
      });
      return correct(tx, menu, { I1: 4, I2: 0 }, ids.admin);
    });
    expect(result.answerKey).toEqual({ I1: 4 });
  });

  it("那週前三名已公布過 → 回 weekRankingPublished，已公布的名單與兌換券不動", async () => {
    const outcome = await asService(async tx => {
      const questionId = await seedAnswered(tx);
      await tx.query(
        `INSERT INTO public.lightning_quiz_week_rankings (week_start, entries, display_days, display_until)
         VALUES ('2026-09-28', $1::jsonb, 1, '2026-10-06')`,
        [JSON.stringify([{ riseDate: "2026-09-30", winners: [{ rank: 1, userId: ids.other, name: "得獎者", pastoralZone: "牧區 A-1", elapsedMs: 4000 }] }])]
      );
      const result = await correct(tx, questionId, 1, ids.admin);
      const { rows: [{ entries }] } = await tx.query(`SELECT entries FROM public.lightning_quiz_week_rankings WHERE week_start = '2026-09-28'`);
      const { rows: vouchers } = await tx.query(`SELECT user_id, voided_at FROM public.lightning_quiz_vouchers WHERE week_start = '2026-09-28'`);
      return { result, entries, vouchers };
    });
    expect(outcome.result).toMatchObject({ weekStart: "2026-09-28", weekRankingPublished: true });
    expect(outcome.entries[0].winners[0].userId).toBe(ids.other);
    expect(outcome.vouchers).toEqual([{ user_id: ids.other, voided_at: null }]);
  });

  it("會友「我的測驗」帶 answerCorrected；後台清單帶更正紀錄", async () => {
    const outcome = await asService(async tx => {
      const questionId = await seedAnswered(tx);
      const historyBefore = (await tx.query(`SELECT public.get_my_lightning_quiz_history('2026-09-30', '2026-09-30', $1) AS h`, [ids.member])).rows[0].h;
      await correct(tx, questionId, 1, ids.admin);
      const history = (await tx.query(`SELECT public.get_my_lightning_quiz_history('2026-09-30', '2026-09-30', $1) AS h`, [ids.member])).rows[0].h;
      const list = (await tx.query(`SELECT public.admin_list_lightning_quiz_questions('2026-09-30', '2026-09-30', $1) AS l`, [ids.admin])).rows[0].l;
      return { historyBefore, history, list };
    });
    expect(outcome.historyBefore[0]).toMatchObject({ answerCorrected: false, result: "wrong" });
    expect(outcome.history[0]).toMatchObject({ answerCorrected: true, result: "correct", answerKey: 1 });
    expect(outcome.history[0]).not.toHaveProperty("originalAnswerKey");
    expect(outcome.list[0]).toMatchObject({ originalAnswerKey: 0, answerKey: 1 });
    expect(typeof outcome.list[0].answerCorrectedAt).toBe("string");
  });
});

describe("大區梯次面板只新增（create_region_stage_cohort，#633）", () => {
  const DEUT = "00000000-0000-0000-c126-000000202612";
  const STAGE3 = "00000000-0000-0000-c026-000000000003";
  const TAOYUAN_DEUT = "00000000-0000-0000-c326-000000202701";
  const createCohort = (tx, { region = "大區 A", source = DEUT, isHidden = true, actor = ids.admin } = {}) => tx.query(
    `SELECT public.create_region_stage_cohort($1, $2::uuid, '2027-02-01', '2027-02-28', $3, $4) AS result`,
    [region, source, isHidden, actor]
  );
  const cohortRows = async tx => (await tx.query(
    `SELECT id, name, start_date::text AS start_date, target_books, is_hidden, rules, source_plan_id
     FROM public.global_plans WHERE plan_kind = 'church_campaign_stage_cohort' ORDER BY id`
  )).rows;

  it("選全教會 12 月申命記：新增一張新 id 的梯次，經卷、規則從來源複製，記下複製來源；既有梯次不變", async () => {
    const outcome = await asService(async tx => {
      const before = await cohortRows(tx);
      const result = (await createCohort(tx)).rows[0].result;
      const after = await cohortRows(tx);
      const source = (await tx.query(`SELECT name, rules FROM public.global_plans WHERE id = $1`, [DEUT])).rows[0];
      return { before, after, result, source };
    });
    const created = outcome.after.find(row => row.id === outcome.result.planId);
    expect(outcome.result).toMatchObject({ created: true, sourcePlanId: DEUT, region: "大區 A", isHidden: true });
    expect(outcome.before.map(row => row.id)).not.toContain(outcome.result.planId);
    expect(created).toMatchObject({
      name: `${outcome.source.name}（大區 A）`,
      start_date: "2027-02-01",
      target_books: ["申命記"],
      is_hidden: true,
      source_plan_id: DEUT
    });
    expect(created.rules).toMatchObject({
      planKind: "church_campaign_stage_cohort",
      name: `${outcome.source.name}（大區 A）`,
      stageNo: 2,
      cohortSourceStageNo: 2,
      cohortRegion: "大區 A",
      awardName: "鐵獎",
      examDate: null,
      parentCampaignId: outcome.source.rules.parentCampaignId
    });
    expect(created.rules.presetKey).toMatch(/^church_r1final_2026_12_cohort_[0-9a-f]{8}$/);
    expect(created.rules).not.toHaveProperty("stages");
    expect(created.rules).not.toHaveProperty("segments");
    // 既有梯次一列都沒動
    expect(outcome.after.filter(row => row.id !== outcome.result.planId)).toEqual(outcome.before);
  });

  it("同一大區、同一張來源再送一次：回 cohort_already_exists，不新增也不修改任何計畫", async () => {
    const outcome = await asService(async tx => {
      await createCohort(tx);
      const before = await cohortRows(tx);
      let error = null;
      await tx.exec(`SAVEPOINT again`);
      try {
        await createCohort(tx, { isHidden: false });
      } catch (caught) {
        error = String(caught.message);
        await tx.exec(`ROLLBACK TO SAVEPOINT again`);
      }
      return { error, before, after: await cohortRows(tx) };
    });
    expect(outcome.error).toMatch(/cohort_already_exists/);
    expect(outcome.after).toEqual(outcome.before);
  });

  it("同一大區換一張來源、或不同大區同一張來源，都可以各自新增", async () => {
    const outcome = await asService(async tx => {
      await tx.query(`INSERT INTO public.great_regions (id, name) VALUES ('10000000-0000-4000-8000-0000000000b1', '大區 B')`);
      const first = (await createCohort(tx)).rows[0].result;
      const otherSource = (await createCohort(tx, { source: STAGE3 })).rows[0].result;
      const otherRegion = (await createCohort(tx, { region: "大區 B" })).rows[0].result;
      return { first, otherSource, otherRegion };
    });
    const ids3 = new Set([outcome.first.planId, outcome.otherSource.planId, outcome.otherRegion.planId]);
    expect(ids3.size).toBe(3);
    expect(outcome.otherSource).toMatchObject({ created: true, sourcePlanId: STAGE3 });
  });

  it("來源只能是全教會正式階段：梯次或不存在的 id 都回 source_plan_not_found", async () => {
    await expect(asService(tx => createCohort(tx, { source: TAOYUAN_DEUT }))).rejects.toThrow(/source_plan_not_found/);
    await expect(asService(tx => createCohort(tx, { source: "70000000-0000-4000-8000-0000000000ff" }))).rejects.toThrow(/source_plan_not_found/);
  });

  it("只有系統管理員／牧師能建立；authenticated 不能冒用身分；anon 不能執行", async () => {
    await expect(asService(tx => createCohort(tx, { actor: ids.member }))).rejects.toThrow(/permission_denied/);
    await expect(as("authenticated", { sub: ids.memberAuth }, tx => createCohort(tx))).rejects.toThrow(/actor_override_forbidden/);
    await expect(as("anon", {}, tx => createCohort(tx, { actor: null }))).rejects.toThrow(/permission denied/);
  });

  it("舊的「大區＋階段號碼」簽章已移除，面板沒有更新既有梯次的路徑", async () => {
    await expect(asService(tx => tx.query(
      `SELECT public.create_region_stage_cohort('大區 A', 3, '2026-11-01', '2026-11-30', TRUE, $1)`, [ids.admin]
    ))).rejects.toThrow(/does not exist/);
  });
});

describe("計畫關聯資料表（plan_groups／source_plan_id，#639）", () => {
  const CHURCH = month => `00000000-0000-0000-c126-0000002026${month}`;
  const TAOYUAN = {
    出埃及記: "00000000-0000-0000-c326-000000202610",
    利未記: "00000000-0000-0000-c326-000000202611",
    民數記: "00000000-0000-0000-c326-000000202612",
    申命記: "00000000-0000-0000-c326-000000202701"
  };

  const groupMembers = async (tx, key) => (await tx.query(
    `SELECT m.plan_id::text AS plan_id, m.slot FROM public.plan_group_members m
     JOIN public.plan_groups g ON g.id = m.group_id WHERE g.key = $1 ORDER BY m.plan_id`,
    [key]
  )).rows;

  it("回填兩組鐵獎：全教會 4 張月度期末賽、桃園 4 張梯次，不互相混用", async () => {
    const outcome = await asService(async tx => ({
      church: await groupMembers(tx, "r1final_church"),
      taoyuan: await groupMembers(tx, "r1final_taoyuan"),
      groups: (await tx.query(`SELECT key, kind, rules->'slots' AS slots FROM public.plan_groups ORDER BY key`)).rows
    }));
    expect(outcome.church).toEqual([
      { plan_id: CHURCH("09"), slot: "出埃及記" },
      { plan_id: CHURCH("10"), slot: "利未記" },
      { plan_id: CHURCH("11"), slot: "民數記" },
      { plan_id: CHURCH("12"), slot: "申命記" }
    ]);
    expect(outcome.taoyuan).toEqual(Object.entries(TAOYUAN).map(([slot, plan_id]) => ({ plan_id, slot })));
    const slots = ["出埃及記", "利未記", "民數記", "申命記"];
    expect(outcome.groups).toEqual([
      { key: "r1final_church", kind: "award", slots },
      { key: "r1final_taoyuan", kind: "award", slots },
      { key: "r2warmup_church", kind: "award", slots: ["約書亞記、士師記、路得記", "撒母耳記上", "撒母耳記下"] } // #822
    ]);
  });

  it("桃園梯次各自記錄全教會同經卷那張為複製來源；全教會月度計畫沒有來源", async () => {
    const rows = await asService(async tx => (await tx.query(
      `SELECT id::text AS id, source_plan_id::text AS source FROM public.global_plans
       WHERE id::text LIKE '00000000-0000-0000-c126-%' OR id::text LIKE '00000000-0000-0000-c326-%' ORDER BY id`
    )).rows);
    expect(rows).toEqual([
      { id: CHURCH("09"), source: null },
      { id: CHURCH("10"), source: null },
      { id: CHURCH("11"), source: null },
      { id: CHURCH("12"), source: null },
      { id: "00000000-0000-0000-c126-000000202702", source: null }, // #822
      { id: "00000000-0000-0000-c126-000000202703", source: null },
      { id: TAOYUAN.出埃及記, source: CHURCH("09") },
      { id: TAOYUAN.利未記, source: CHURCH("10") },
      { id: TAOYUAN.民數記, source: CHURCH("11") },
      { id: TAOYUAN.申命記, source: CHURCH("12") }
    ]);
  });

  it("同一大區對同一張來源只能有一張；不同大區可以；不能以自己為來源", async () => {
    const insertCopy = (tx, id, region) => tx.query(
      `INSERT INTO public.global_plans (id, name, start_date, end_date, target_books, audience_regions, source_plan_id)
       VALUES ($1, '複製', '2026-10-01', '2026-10-31', ARRAY['利未記'], ARRAY[$2], $3)`,
      [id, region, CHURCH("10")]
    );
    await expect(asService(tx => insertCopy(tx, "70000000-0000-4000-8000-000000000001", "桃園")))
      .rejects.toThrow(/global_plans_source_region_key/);
    await expect(asService(tx => insertCopy(tx, "70000000-0000-4000-8000-000000000001", "大區 A"))).resolves.toBeDefined();
    await expect(asService(tx => tx.query(`UPDATE public.global_plans SET source_plan_id = id WHERE id = $1`, [CHURCH("09")])))
      .rejects.toThrow(/global_plans_source_not_self/);
  });

  it("刪掉來源時梯次留著、來源設回 NULL；刪掉計畫時分組成員跟著刪", async () => {
    const outcome = await asService(async tx => {
      await tx.query(`DELETE FROM public.global_plans WHERE id = $1`, [CHURCH("10")]);
      return {
        cohort: (await tx.query(`SELECT source_plan_id FROM public.global_plans WHERE id = $1`, [TAOYUAN.利未記])).rows,
        church: await groupMembers(tx, "r1final_church")
      };
    });
    expect(outcome.cohort).toEqual([{ source_plan_id: null }]);
    expect(outcome.church.map(m => m.slot)).toEqual(["出埃及記", "民數記", "申命記"]);
  });

  it("登入者只能讀、不能寫；anon 完全不能讀", async () => {
    const read = await as("authenticated", { sub: ids.memberAuth }, async tx =>
      (await tx.query(`SELECT count(*)::int AS n FROM public.plan_group_members`)).rows[0].n);
    expect(read).toBe(11);
    await expect(as("authenticated", { sub: ids.memberAuth }, tx =>
      tx.query(`INSERT INTO public.plan_groups (key, kind, name) VALUES ('x', 'award', 'x')`)))
      .rejects.toThrow(/permission denied/);
    await expect(as("anon", {}, tx => tx.query(`SELECT 1 FROM public.plan_groups`))).rejects.toThrow(/permission denied/);
  });
});

describe("小測驗補讀日（沒排章節的日子不出題，#641）", () => {
  // 利未記 27 章分給 31 天：取整數 0 章、餘數 27 從第 1 天起每天補 1 章 → 最後 4 天沒有章節。
  // 用遠在未來的日期，日曆的「今天」不管哪天跑都在這個月之前。
  const REST_PLAN = "40000000-0000-4000-8000-000000000641";
  const RULES = {
    segments: [{ label: "2099年10月", startDate: "2099-10-01", endDate: "2099-10-31", readings: [{ book: "利未記", from: 1, to: 27 }] }]
  };
  const withRestPlan = fn => asService(async tx => {
    await tx.query(
      `INSERT INTO public.global_plans (id, name, start_date, end_date, target_books, rules)
       VALUES ($1, '補讀日測試', '2099-10-01', '2099-10-31', ARRAY['LEV'], $2::jsonb)`,
      [REST_PLAN, JSON.stringify(RULES)]
    );
    return fn(tx);
  });
  const calendar = (tx, from, days) => tx.query(
    `SELECT public.get_daily_quiz_calendar($1, $2::date, $3, $4) AS result`, [REST_PLAN, from, days, ids.admin]
  ).then(({ rows: [{ result }] }) => result.days);

  it("每天分到幾章和 Edge Function／會友排程同一套算法", async () => {
    const counts = await withRestPlan(async tx => (await tx.query(
      `SELECT d::date AS day, public._daily_quiz_reading_chapter_count($1, d::date) AS n
       FROM generate_series('2099-10-26'::date, '2099-10-31'::date, '1 day') AS d`, [REST_PLAN]
    )).rows.map(row => row.n));
    expect(counts).toEqual([1, 1, 0, 0, 0, 0]);
  });

  it("沒有 segments 的計畫不判定（回 NULL），不會被當成補讀日", async () => {
    const { rows: [{ n }] } = await asService(tx => tx.query(
      `SELECT public._daily_quiz_reading_chapter_count($1, '2026-10-01') AS n`, [ids.plan]
    ));
    expect(n).toBeNull();
  });

  it("日曆把沒排章節的日子標成 rest_day，不需要處理、也沒有錯誤", async () => {
    const days = await withRestPlan(async tx => {
      // 舊資料：以前按「請 AI 出題」留下的失敗紀錄，也要被補讀日蓋過
      await tx.query(
        `INSERT INTO public.daily_quizzes (global_plan_id, quiz_date, variant, generation_status, generation_error)
         VALUES ($1, '2099-10-28', 'A', 'failed', 'scripture:no_reading_chapters')`, [REST_PLAN]
      );
      return calendar(tx, "2099-10-27", 5);
    });
    expect(days.map(day => day.status)).toEqual(["waiting", "rest_day", "rest_day", "rest_day", "rest_day"]);
    expect(days.slice(1).every(day => day.needsAttention === false && day.aiError === null)).toBe(true);
  });

  it("補讀日按「請 AI 出題」直接擋下，不建紀錄", async () => {
    await expect(withRestPlan(tx => tx.query(
      `SELECT public.swap_daily_quiz_version($1, '2099-10-29', $2)`, [REST_PLAN, ids.admin]
    ))).rejects.toThrow(/quiz_rest_day/);
  });

  it("輔助函式只給 service_role", async () => {
    await expect(as("authenticated", { sub: ids.adminAuth }, tx => tx.query(
      `SELECT public._daily_quiz_reading_chapter_count($1, '2026-10-01')`, [ids.plan]
    ))).rejects.toThrow(/permission denied/);
  });
});

describe("小測驗補發過去沒發出去的日子（publish_daily_quiz_makeup，#643）", () => {
  // 日期都相對於「台北的今天」，任何一天跑結果都一樣
  const taipeiToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(new Date());
  const shift = (iso, days) => {
    const [y, m, d] = iso.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
  };
  const TODAY = taipeiToday();
  const PAST = shift(TODAY, -2);
  const SKIPPED = shift(TODAY, -3);
  const NO_QUIZ = shift(TODAY, -4);
  const LIVE_PLAN = "40000000-0000-4000-8000-000000000643";
  const ENDED_PLAN = "40000000-0000-4000-8000-000000000644";
  const segments = (start, end, to) => ({ segments: [{ startDate: start, endDate: end, readings: [{ book: "創世記", from: 1, to }] }] });

  const withPlans = fn => asService(async tx => {
    const plan = (id, start, end, to) => tx.query(
      `INSERT INTO public.global_plans (id, name, start_date, end_date, target_books, rules)
       VALUES ($1, '補發測試', $2, $3, ARRAY['GEN'], $4::jsonb)`,
      [id, start, end, JSON.stringify(segments(start, end, to))]
    );
    // 進行中的計畫：前後各 5 天、每天 1 章；已結束的計畫：昨天結束
    await plan(LIVE_PLAN, shift(TODAY, -5), shift(TODAY, 5), 11);
    await plan(ENDED_PLAN, shift(TODAY, -10), shift(TODAY, -1), 10);
    const readyQuiz = (planId, date) => tx.query(
      `INSERT INTO public.daily_quizzes (global_plan_id, quiz_date, variant, questions, generation_status, review_status)
       VALUES ($1, $2, 'A', $3, 'ready', 'approved')`, [planId, date, JSON.stringify(QUESTIONS)]
    );
    await readyQuiz(LIVE_PLAN, PAST);
    await readyQuiz(LIVE_PLAN, SKIPPED);
    await readyQuiz(LIVE_PLAN, TODAY);
    await readyQuiz(LIVE_PLAN, shift(TODAY, 1));
    await readyQuiz(ENDED_PLAN, shift(TODAY, -3));
    await tx.query(`INSERT INTO public.quiz_daily_overrides (global_plan_id, quiz_date, skip) VALUES ($1, $2, TRUE)`, [LIVE_PLAN, SKIPPED]);
    return fn(tx);
  });
  const makeup = (tx, planId, date, actor = ids.admin) => tx.query(
    `SELECT public.publish_daily_quiz_makeup($1, $2::date, $3) AS result`, [planId, date, actor]
  ).then(({ rows: [{ result }] }) => result);
  const calendarDay = async (tx, date) => (await tx.query(
    `SELECT public.get_daily_quiz_calendar($1, $2::date, 1, $3) AS result`, [LIVE_PLAN, date, ids.admin]
  )).rows[0].result.days[0];

  it("補發發給全部小組，作答到今天 23:59（台北）；會友今天的畫面看得到", async () => {
    const outcome = await withPlans(async tx => {
      const before = await calendarDay(tx, PAST);
      const result = await makeup(tx, LIVE_PLAN, PAST);
      const { rows: pubs } = await tx.query(
        `SELECT small_group_id,
           answer_close_at = ((((now() AT TIME ZONE 'Asia/Taipei')::date) + TIME '23:59:59') AT TIME ZONE 'Asia/Taipei') AS closes_tonight
         FROM public.quiz_publications WHERE global_plan_id = $1 AND quiz_date = $2`, [LIVE_PLAN, PAST]
      );
      const groups = (await tx.query(`SELECT count(*)::int AS n FROM public.small_groups`)).rows[0].n;
      const { rows: [{ dashboard }] } = await tx.query(
        `SELECT public.get_daily_quiz_dashboard($1, $2::date, $3) AS dashboard`, [LIVE_PLAN, TODAY, ids.member]
      );
      const after = await calendarDay(tx, PAST);
      return { before, result, pubs, groups, dashboard, after };
    });
    expect(outcome.before).toMatchObject({ status: "scheduled", canMakeup: true, needsAttention: false });
    expect(outcome.result).toMatchObject({ source: "ai", publishedCount: outcome.groups });
    expect(outcome.pubs).toHaveLength(outcome.groups);
    expect(outcome.pubs.every(pub => pub.closes_tonight)).toBe(true);
    expect(outcome.dashboard.myQuiz).toBeNull();
    expect(outcome.dashboard.makeupQuizzes).toHaveLength(1);
    expect(outcome.dashboard.makeupQuizzes[0]).toMatchObject({ quizDate: PAST, attempt: null });
    expect(outcome.dashboard.makeupQuizzes[0].questions).toHaveLength(QUESTIONS.length);
    expect(outcome.after).toMatchObject({ status: "open", canMakeup: false });
  });

  it("截止後就不再出現在會友的補發清單", async () => {
    const dashboard = await withPlans(async tx => {
      await makeup(tx, LIVE_PLAN, PAST);
      await tx.query(`UPDATE public.quiz_publications SET answer_close_at = now() - INTERVAL '1 minute' WHERE quiz_date = $1`, [PAST]);
      return (await tx.query(`SELECT public.get_daily_quiz_dashboard($1, $2::date, $3) AS d`, [LIVE_PLAN, TODAY, ids.member])).rows[0].d;
    });
    expect(dashboard.makeupQuizzes).toEqual([]);
  });

  it("只有系統管理員能補發，而且只限符合條件的過去日子", async () => {
    await expect(withPlans(tx => makeup(tx, LIVE_PLAN, PAST, ids.member))).rejects.toThrow(/quiz_publish_admin_only/);
    await expect(withPlans(tx => makeup(tx, LIVE_PLAN, shift(TODAY, 1)))).rejects.toThrow(/quiz_publish_not_yet/);
    await expect(withPlans(tx => makeup(tx, LIVE_PLAN, SKIPPED))).rejects.toThrow(/quiz_day_skipped/);
    await expect(withPlans(tx => makeup(tx, LIVE_PLAN, NO_QUIZ))).rejects.toThrow(/quiz_not_ready/);
    await expect(withPlans(tx => makeup(tx, ENDED_PLAN, shift(TODAY, -3)))).rejects.toThrow(/quiz_makeup_plan_ended/);
    await expect(withPlans(async tx => {
      await makeup(tx, LIVE_PLAN, PAST);
      return makeup(tx, LIVE_PLAN, PAST);
    })).rejects.toThrow(/quiz_already_published/);
  });

  const CUSTOM = [
    { id: "c1", type: "truefalse", payload: { stem: "自訂一" }, answerKey: true, explanation: "" },
    { id: "c2", type: "truefalse", payload: { stem: "自訂二" }, answerKey: false, explanation: "" }
  ];

  it("可補發的過去日子能請 AI 出題、改成自訂題目；計畫結束後照舊擋下", async () => {
    // 通過日期檢查後才會去讀 Vault；測試環境沒有密鑰，所以停在這一步就代表沒被日期擋
    await expect(withPlans(tx => tx.query(`SELECT public.swap_daily_quiz_version($1, $2::date, $3)`, [LIVE_PLAN, NO_QUIZ, ids.admin])))
      .rejects.toThrow(/quiz_generation_secret_missing/);
    await expect(withPlans(tx => tx.query(`SELECT public.swap_daily_quiz_version($1, $2::date, $3)`, [ENDED_PLAN, shift(TODAY, -3), ids.admin])))
      .rejects.toThrow(/quiz_date_passed/);

    const result = await withPlans(async tx => {
      await tx.query(`SELECT public.set_daily_quiz_day_custom($1, $2::date, $3::jsonb, $4)`, [LIVE_PLAN, NO_QUIZ, JSON.stringify(CUSTOM), ids.admin]);
      return makeup(tx, LIVE_PLAN, NO_QUIZ);
    });
    expect(result).toMatchObject({ source: "custom" });
  });

  // #688：自動發佈關著（或還沒掃到）時，今天的題目可以立即發佈；之後的自動發佈不會重複發
  it("今天可以立即發佈：發給全部小組、作答到今天 23:59，會友今天的小測驗就是這份", async () => {
    const outcome = await withPlans(async tx => {
      const before = await calendarDay(tx, TODAY);
      const result = await makeup(tx, LIVE_PLAN, TODAY);
      const { rows: pubs } = await tx.query(
        `SELECT answer_close_at = ((((now() AT TIME ZONE 'Asia/Taipei')::date) + TIME '23:59:59') AT TIME ZONE 'Asia/Taipei') AS closes_tonight
         FROM public.quiz_publications WHERE global_plan_id = $1 AND quiz_date = $2`, [LIVE_PLAN, TODAY]
      );
      const groups = (await tx.query(`SELECT count(*)::int AS n FROM public.small_groups`)).rows[0].n;
      const { rows: [{ dashboard }] } = await tx.query(
        `SELECT public.get_daily_quiz_dashboard($1, $2::date, $3) AS dashboard`, [LIVE_PLAN, TODAY, ids.member]
      );
      // 自動發佈規則打開後掃一次：已經發過就跳過
      await tx.query(
        `INSERT INTO public.app_feature_settings (key, enabled) VALUES ('daily_quiz', TRUE)
         ON CONFLICT (key) DO UPDATE SET enabled = TRUE`
      );
      await tx.query(
        `INSERT INTO public.quiz_auto_publish_rules (global_plan_id, enabled, enabled_by) VALUES ($1, TRUE, $2)`, [LIVE_PLAN, ids.admin]
      );
      const sweep = (await tx.query(`SELECT public.run_daily_quiz_auto_publish() AS r`)).rows[0].r;
      const pubsAfterSweep = (await tx.query(
        `SELECT count(*)::int AS n FROM public.quiz_publications WHERE global_plan_id = $1 AND quiz_date = $2`, [LIVE_PLAN, TODAY]
      )).rows[0].n;
      const after = await calendarDay(tx, TODAY);
      return { before, result, pubs, groups, dashboard, sweep, pubsAfterSweep, after };
    });
    expect(outcome.before).toMatchObject({ status: "scheduled", canMakeup: false });
    expect(outcome.result).toMatchObject({ quizDate: TODAY, source: "ai", publishedCount: outcome.groups });
    expect(outcome.pubs).toHaveLength(outcome.groups);
    expect(outcome.pubs.every(pub => pub.closes_tonight)).toBe(true);
    expect(outcome.dashboard.myQuiz).toMatchObject({ quizDate: TODAY, attempt: null });
    expect(outcome.dashboard.makeupQuizzes).toEqual([]);
    expect(outcome.sweep.plans.find(plan => plan.planId === LIVE_PLAN)).toMatchObject({ status: "already_published" });
    expect(outcome.pubsAfterSweep).toBe(outcome.groups);
    expect(outcome.after).toMatchObject({ status: "open" });
  });

  it("今天立即發佈照樣擋：已發過、這天不發、題目沒備妥、非管理員", async () => {
    await expect(withPlans(tx => makeup(tx, LIVE_PLAN, TODAY, ids.member))).rejects.toThrow(/quiz_publish_admin_only/);
    await expect(withPlans(async tx => {
      await makeup(tx, LIVE_PLAN, TODAY);
      return makeup(tx, LIVE_PLAN, TODAY);
    })).rejects.toThrow(/quiz_already_published/);
    await expect(withPlans(async tx => {
      await tx.query(`INSERT INTO public.quiz_daily_overrides (global_plan_id, quiz_date, skip) VALUES ($1, $2, TRUE)`, [LIVE_PLAN, TODAY]);
      return makeup(tx, LIVE_PLAN, TODAY);
    })).rejects.toThrow(/quiz_day_skipped/);
    await expect(withPlans(async tx => {
      await tx.query(`DELETE FROM public.daily_quizzes WHERE global_plan_id = $1 AND quiz_date = $2`, [LIVE_PLAN, TODAY]);
      return makeup(tx, LIVE_PLAN, TODAY);
    })).rejects.toThrow(/quiz_not_ready/);
  });
});

describe("合併重複帳號（admin_merge_profiles，#655）", () => {
  // 換登入方式開出的新帳號（source）併回原本的帳號（target）
  const M = {
    target: "21000000-0000-4000-8000-000000000001",
    source: "21000000-0000-4000-8000-000000000002",
    sourceMember: "22000000-0000-4000-8000-000000000002",
    teamA: "23000000-0000-4000-8000-000000000001",
    teamB: "23000000-0000-4000-8000-000000000002"
  };
  const one = async (tx, sql, params = []) => (await tx.query(sql, params)).rows[0];
  const n = async (tx, sql, params = []) => Number((await one(tx, sql, params)).n);

  /** 以資料庫擁有者身分建好兩個帳號的資料，fn 跑完一律 rollback。 */
  async function withAccounts(fn) {
    let result;
    let failure;
    try {
      await db.transaction(async tx => {
        try {
          const role = (await one(tx, `SELECT id FROM public.role_definitions WHERE code = 'member'`)).id;
          await tx.query(
            `INSERT INTO public.profiles (id, name, role_id, email, phone, nlc_member_id, is_active) VALUES
               ($1, '重複會友', $3, NULL, '0912000000', NULL, TRUE),
               ($2, '重複會友', $3, 'dup@example.invalid', NULL, $4, TRUE)`,
            [M.target, M.source, role, M.sourceMember]
          );
          // 10 月利未記已結束（固定期程、教會挑戰階段）：直接寫入要略過各種「已結束」檢查
          await tx.exec(`SET LOCAL session_replication_role = replica`);
          const g10 = (await one(tx, `SELECT id FROM public.global_plans WHERE rules->>'presetKey' = 'church_r1final_2026_10'`)).id;
          const plan = async (userId, globalPlanId, round) => (await one(tx,
            `INSERT INTO public.reading_plans (user_id, global_plan_id, name, start_date, end_date, target_books, current_round)
             SELECT $1, id, name, start_date, end_date, target_books, $3 FROM public.global_plans WHERE id = $2 RETURNING id`,
            [userId, globalPlanId, round])).id;
          const targetPlan = await plan(M.target, g10, 1);
          const sourcePlan = await plan(M.source, g10, 2);
          const sourceOnlyPlan = await plan(M.source, ids.plan, 1);
          const log = (userId, planId, book, chapter, readAt) => tx.query(
            `INSERT INTO public.reading_logs (user_id, plan_id, book, chapter, read_at) VALUES ($1, $2, $3, $4, $5)`,
            [userId, planId, book, chapter, readAt]
          );
          await log(M.target, targetPlan, "利未記", 1, "2026-10-05T01:00:00Z");
          await log(M.target, targetPlan, "利未記", 2, "2026-10-06T01:00:00Z");
          await log(M.source, sourcePlan, "利未記", 2, "2026-10-01T01:00:00Z"); // 比 target 早
          await log(M.source, sourcePlan, "利未記", 3, "2026-10-31T01:00:00Z");
          await log(M.source, sourceOnlyPlan, "創世記", 1, "2026-10-20T01:00:00Z");
          await log(M.target, null, "創世記", 5, "2026-09-01T01:00:00Z");
          await log(M.source, null, "創世記", 5, "2026-09-02T01:00:00Z");
          await log(M.source, null, "創世記", 6, "2026-09-03T01:00:00Z");
          // 兩人在同一階段各在一隊：source 的隊員資格衝突（每人每階段每組別一隊），隊長改成 target
          await tx.query(
            `INSERT INTO public.reading_teams (id, global_plan_id, division, name, captain_id, invite_code) VALUES
               ($1, $3, 3, '甲隊', $4, 'MERGEAAA01'), ($2, $3, 3, '乙隊', $5, 'MERGEBBB01')`,
            [M.teamA, M.teamB, g10, M.target, M.source]
          );
          await tx.query(
            `INSERT INTO public.reading_team_members (team_id, global_plan_id, division, user_id, member_role) VALUES
               ($1, $3, 3, $4, 'captain'), ($2, $3, 3, $5, 'captain')`,
            [M.teamA, M.teamB, g10, M.target, M.source]
          );
          await tx.query(
            `INSERT INTO public.user_identities (profile_id, provider, provider_user_id, is_primary) VALUES
               ($1, 'logto', 'merge-sub-phone', TRUE), ($2, 'logto', 'merge-sub-email', TRUE)`,
            [M.target, M.source]
          );
          // 兩個帳號都答了同一份小測驗
          await tx.query(
            `INSERT INTO public.quiz_attempts (publication_id, user_id, answers, score, total, status, completed_at) VALUES
               ($1, $2, '[]', 2, 2, 'submitted', now()), ($1, $3, '[]', 0, 2, 'submitted', now())`,
            [ids.publication, M.target, M.source]
          );
          // source 收過已讀的關心提醒：送出後收件人不能改（enforce_care_reminder_transition，#660）
          await tx.query(
            `INSERT INTO public.care_reminders (sender_id, recipient_id, reason, status, read_at, created_at)
             VALUES ($1, $2, 'care', 'read', '2026-10-02T01:00:00Z', '2026-10-01T01:00:00Z')`,
            [ids.admin, M.source]
          );
          await tx.exec(`SET LOCAL session_replication_role = DEFAULT`);
          result = await fn(tx, { g10, targetPlan, sourcePlan, sourceOnlyPlan });
        } catch (error) {
          failure = error;
        }
        await tx.rollback();
      });
    } catch (error) {
      if (!failure && !/rollback|aborted/i.test(String(error?.message))) throw error;
    }
    if (failure) throw failure;
    return result;
  }

  const merge = async (tx, dryRun, source = M.source, target = M.target) =>
    (await one(tx, `SELECT public.admin_merge_profiles($1, $2, $3) AS r`, [source, target, dryRun])).r;

  const snapshot = async tx => ({
    sourcePlans: await n(tx, `SELECT count(*) AS n FROM public.reading_plans WHERE user_id = $1`, [M.source]),
    sourceLogs: await n(tx, `SELECT count(*) AS n FROM public.reading_logs WHERE user_id = $1`, [M.source]),
    targetLogs: await n(tx, `SELECT count(*) AS n FROM public.reading_logs WHERE user_id = $1`, [M.target]),
    sourceIdentities: await n(tx, `SELECT count(*) AS n FROM public.user_identities WHERE profile_id = $1`, [M.source]),
    sourceActive: (await one(tx, `SELECT is_active FROM public.profiles WHERE id = $1`, [M.source])).is_active,
    merges: await n(tx, `SELECT count(*) AS n FROM public.profile_merges`)
  });

  it("預覽：回報各表要搬幾筆、幾筆衝突，但什麼都不改", async () => {
    const outcome = await withAccounts(async tx => {
      const before = await snapshot(tx);
      const report = await merge(tx, true);
      return { before, report, after: await snapshot(tx) };
    });
    expect(outcome.after).toEqual(outcome.before);
    expect(outcome.report).toMatchObject({
      dryRun: true,
      readingPlans: { moved: 1, mergedIntoExisting: 1 },
      readingLogs: { moved: 3, duplicatesDropped: 2, earlierReadAtKept: 1 }
    });
    const other = Object.fromEntries(outcome.report.otherTables.map(row => [`${row.table}.${row.column}`, row]));
    expect(other["public.reading_team_members.user_id"]).toMatchObject({ moved: 0, conflictsDeleted: 1 });
    expect(other["public.reading_teams.captain_id"]).toMatchObject({ moved: 1, conflictsDeleted: 0 });
    expect(other["public.user_identities.profile_id"]).toMatchObject({ moved: 1 });
    expect(other["public.quiz_attempts.user_id"]).toMatchObject({ moved: 0, conflictsDeleted: 1 });
    expect(other["public.care_reminders.recipient_id"]).toMatchObject({ moved: 1 });
  });

  it("執行：資料搬到原本的帳號，重複的只留一筆（保留較早的打卡時間），新帳號停用", async () => {
    const outcome = await withAccounts(async (tx, plans) => {
      // target 提醒過 source：改指 target 會變成寄給自己（CHECK），留在來源帳號
      await tx.query(
        `INSERT INTO public.care_reminders (sender_id, recipient_id, reason) VALUES ($1, $2, 'care')`,
        [M.target, M.source]
      );
      const report = await merge(tx, false);
      const logs = (await tx.query(
        `SELECT plan_id, book, chapter, read_at FROM public.reading_logs WHERE user_id = $1 ORDER BY book, chapter`, [M.target]
      )).rows;
      return {
        report,
        plans,
        after: await snapshot(tx),
        targetPlans: (await tx.query(`SELECT id, current_round FROM public.reading_plans WHERE user_id = $1 ORDER BY current_round`, [M.target])).rows,
        logs,
        teams: (await tx.query(`SELECT team_id FROM public.reading_team_members WHERE user_id IN ($1, $2)`, [M.target, M.source])).rows,
        captainB: (await one(tx, `SELECT captain_id FROM public.reading_teams WHERE id = $1`, [M.teamB])).captain_id,
        identities: (await tx.query(`SELECT provider_user_id, is_primary FROM public.user_identities WHERE profile_id = $1 ORDER BY provider_user_id`, [M.target])).rows,
        attempts: (await tx.query(`SELECT user_id, score FROM public.quiz_attempts WHERE publication_id = $1 AND user_id IN ($2, $3)`, [ids.publication, M.target, M.source])).rows,
        source: await one(tx, `SELECT is_active, nlc_member_id, email FROM public.profiles WHERE id = $1`, [M.source]),
        target: await one(tx, `SELECT is_active, email FROM public.profiles WHERE id = $1`, [M.target]),
        mergeLog: await one(tx, `SELECT source_profile_id, target_profile_id, jsonb_array_length(removed_rows) AS removed FROM public.profile_merges`),
        reminders: (await tx.query(
          `SELECT sender_id, recipient_id FROM public.care_reminders WHERE $1 IN (sender_id, recipient_id) OR $2 IN (sender_id, recipient_id) ORDER BY sender_id`,
          [M.target, M.source]
        )).rows,
        triggers: (await tx.query(
          `SELECT tgname, tgenabled FROM pg_trigger
           WHERE tgname IN ('trg_reading_plans_progress_transition', 'trg_reading_log_stage_progress_open', 'trg_care_reminders_transition',
                            'trg_block_ended_stage_teams', 'trg_block_ended_stage_team_members')`
        )).rows,
        disabledTriggers: await n(tx, `SELECT count(*) AS n FROM pg_trigger WHERE NOT tgisinternal AND tgenabled = 'D'`)
      };
    });
    const { plans } = outcome;
    expect(outcome.report).toMatchObject({ dryRun: false });
    expect(outcome.after).toMatchObject({ sourcePlans: 0, sourceLogs: 0, sourceIdentities: 0, sourceActive: false, merges: 1 });
    expect(outcome.targetPlans).toEqual([
      { id: plans.sourceOnlyPlan, current_round: 1 },
      { id: plans.targetPlan, current_round: 2 }
    ]);
    const byChapter = Object.fromEntries(outcome.logs.map(row => [`${row.book}${row.chapter}`, row]));
    expect(Object.keys(byChapter).sort()).toEqual(["利未記1", "利未記2", "利未記3", "創世記1", "創世記5", "創世記6"].sort());
    expect(byChapter["利未記2"].plan_id).toBe(plans.targetPlan);
    expect(new Date(byChapter["利未記2"].read_at).toISOString()).toBe("2026-10-01T01:00:00.000Z");
    expect(byChapter["利未記3"].plan_id).toBe(plans.targetPlan);
    expect(byChapter["創世記1"].plan_id).toBe(plans.sourceOnlyPlan);
    expect(new Date(byChapter["創世記5"].read_at).toISOString()).toBe("2026-09-01T01:00:00.000Z");
    expect(outcome.teams).toEqual([{ team_id: M.teamA }]);
    expect(outcome.captainB).toBe(M.target);
    expect(outcome.identities).toEqual([
      { provider_user_id: "merge-sub-email", is_primary: false },
      { provider_user_id: "merge-sub-phone", is_primary: true }
    ]);
    expect(outcome.attempts).toEqual([{ user_id: M.target, score: 2 }]);
    expect(outcome.source).toEqual({ is_active: false, nlc_member_id: null, email: null });
    expect(outcome.target).toEqual({ is_active: true, email: "dup@example.invalid" });
    // 刪掉的：重複的 2 筆打卡、併入後的來源計畫、衝突的隊員資格、重複的小測驗作答
    expect(outcome.mergeLog).toMatchObject({ source_profile_id: M.source, target_profile_id: M.target, removed: 5 });
    // 已讀的關心提醒改寄給 target；target 寄給 source 的那則留在 source（不能寄給自己）
    expect(outcome.reminders).toEqual(expect.arrayContaining([
      { sender_id: ids.admin, recipient_id: M.target },
      { sender_id: M.target, recipient_id: M.source }
    ]));
    expect(outcome.reminders).toHaveLength(2);
    // 暫停的觸發器全部恢復
    expect(outcome.triggers).toHaveLength(5);
    for (const trigger of outcome.triggers) expect(trigger.tgenabled).toBe("O");
    expect(outcome.disabledTriggers).toBe(0);
  });

  it("同一個帳號、找不到帳號、已經併過的帳號：擋下", async () => {
    await expect(withAccounts(tx => merge(tx, true, M.source, M.source))).rejects.toThrow(/profile_merge_same_profile/);
    await expect(withAccounts(tx => merge(tx, true, "21000000-0000-4000-8000-0000000000ff"))).rejects.toThrow(/profile_merge_profile_not_found/);
    await expect(withAccounts(async tx => {
      await merge(tx, false);
      return merge(tx, true);
    })).rejects.toThrow(/profile_merge_already_merged/);
  });

  it("只給 service_role：會友和 anon 都不能呼叫", async () => {
    const privileges = await asService(async tx => one(tx,
      `SELECT has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
              has_function_privilege('service_role', p.oid, 'EXECUTE') AS service
       FROM pg_proc p WHERE p.proname = 'admin_merge_profiles'`));
    expect(privileges).toEqual({ anon: false, authenticated: false, service: true });
  });
});

describe("驗證舊的登入方式後找回計畫（account_recovery_*，#664）", () => {
  // 來源＝換登入方式開出來的空帳號；目標＝原本有計畫的舊帳號。和手動合併的 4 位（舊併新）方向相反，
  // 見 migration 檔頭：來源是空的，保留舊帳號，舊帳號的會員 ID、組織、角色都不動。
  const R = {
    source: "24000000-0000-4000-8000-000000000001",
    target: "24000000-0000-4000-8000-000000000002",
    sourceMember: "25000000-0000-4000-8000-000000000001",
    targetMember: "25000000-0000-4000-8000-000000000002",
    sourceSub: "recovery-sub-email",
    targetSub: "recovery-sub-phone"
  };
  const NONCE = "a".repeat(64);
  // challenge 的時間是交易開始的 now()，這裡一定比它晚
  const FRESH_LOGIN = () => new Date(Date.now() + 60_000).toISOString();
  const one = async (tx, sql, params = []) => (await tx.query(sql, params)).rows[0];
  const roleId = async (tx, code) => (await one(tx, `SELECT id FROM public.role_definitions WHERE code = $1`, [code])).id;
  const disabledProfileTriggers = async tx => (await one(tx,
    `SELECT count(*)::int AS n FROM pg_trigger WHERE NOT tgisinternal AND tgenabled = 'D' AND tgrelid = 'public.profiles'::regclass`
  )).n;

  const setProfile = (id, sql) => tx => tx.query(`UPDATE public.profiles SET ${sql} WHERE id = $1`, [id]);

  /** 建好一空一舊兩個帳號，prepare 先動手腳（用資料庫擁有者身分），fn 以 service_role 呼叫 RPC，最後一律 rollback。 */
  async function withRecovery({ prepare, fn }) {
    let result;
    let failure;
    try {
      await db.transaction(async tx => {
        try {
          const member = await roleId(tx, "member");
          await tx.query(
            `INSERT INTO public.profiles (id, name, role_id, email, phone, nlc_member_id, great_region, pastoral_zone, small_group, is_active, created_at) VALUES
               ($1, '會友', $3, 'new@example.invalid', NULL, $4, '', '', '', TRUE, now() - INTERVAL '1 day'),
               ($2, '會友', $3, NULL, '0912000000', $5, '大區 A', '牧區 A-1', '小組 A-1-1', TRUE, now() - INTERVAL '200 days')`,
            [R.source, R.target, member, R.sourceMember, R.targetMember]
          );
          await tx.query(
            `INSERT INTO public.user_identities (profile_id, provider, provider_user_id, is_primary) VALUES
               ($1, 'logto', $3, TRUE), ($2, 'logto', $4, TRUE)`,
            [R.source, R.target, R.sourceSub, R.targetSub]
          );
          await tx.query(
            `INSERT INTO public.reading_plans (user_id, global_plan_id, name, start_date, end_date, target_books)
             SELECT $1, id, name, start_date, end_date, target_books FROM public.global_plans WHERE id = $2`,
            [R.target, ids.plan]
          );
          if (prepare) await prepare(tx);
          const service = async (sql, params) => {
            await tx.exec(`SET LOCAL ROLE service_role`);
            try {
              return (await tx.query(sql, params)).rows[0]?.r;
            } finally {
              await tx.exec(`RESET ROLE`);
            }
          };
          result = await fn({
            tx,
            start: (nonce = NONCE, sub = R.sourceSub) =>
              service(`SELECT public.account_recovery_start($1, $2) AS r`, [sub, nonce]),
            merge: ({ source = R.sourceSub, target = R.targetSub, nonce = NONCE, authTime = FRESH_LOGIN() } = {}) =>
              service(`SELECT public.account_recovery_merge($1, $2, $3, $4, 'req-1') AS r`, [source, target, nonce, authTime]),
            challenge: (nonce = NONCE) => one(tx, `SELECT * FROM public.account_recovery_challenges WHERE nonce_hash = $1`, [nonce]),
            unmerged: async () => {
              const merges = (await one(tx, `SELECT count(*)::int AS n FROM public.profile_merges WHERE source_profile_id = $1`, [R.source])).n;
              const identity = await one(tx, `SELECT profile_id FROM public.user_identities WHERE provider_user_id = $1`, [R.sourceSub]);
              return merges === 0 && identity.profile_id === R.source;
            }
          });
        } catch (error) {
          failure = error;
        }
        await tx.rollback();
      });
    } catch (error) {
      if (!failure && !/rollback|aborted/i.test(String(error?.message))) throw error;
    }
    if (failure) throw failure;
    return result;
  }

  it("通過：兩個登入方式都進舊帳號，舊帳號的資料不動，來源停用，稽核記下觸發來源，觸發器恢復", async () => {
    const outcome = await withRecovery({
      fn: async ({ tx, start, merge, challenge }) => {
        expect(await start()).toEqual({ ok: true });
        const result = await merge();
        return {
          result,
          identities: (await tx.query(`SELECT provider_user_id FROM public.user_identities WHERE profile_id = $1 ORDER BY 1`, [R.target])).rows.map(row => row.provider_user_id),
          source: await one(tx, `SELECT is_active, nlc_member_id, email FROM public.profiles WHERE id = $1`, [R.source]),
          target: await one(tx, `SELECT id, nlc_member_id, pastoral_zone, is_active, email, phone FROM public.profiles WHERE id = $1`, [R.target]),
          log: await one(tx, `SELECT source_profile_id, target_profile_id, report FROM public.profile_merges`),
          challenge: await challenge(),
          disabled: await disabledProfileTriggers(tx)
        };
      }
    });
    expect(outcome.result).toEqual({ ok: true });
    expect(outcome.identities).toEqual([R.sourceSub, R.targetSub].sort());
    expect(outcome.source).toEqual({ is_active: false, nlc_member_id: null, email: null });
    expect(outcome.target).toMatchObject({
      nlc_member_id: R.targetMember, pastoral_zone: "牧區 A-1", is_active: true,
      email: "new@example.invalid", phone: "0912000000"
    });
    expect(outcome.log).toMatchObject({ source_profile_id: R.source, target_profile_id: R.target });
    expect(outcome.log.report.trigger).toMatchObject({ source: "self_service_recovery", function: "recover-plan", requestId: "req-1" });
    expect(JSON.stringify(outcome.log.report)).not.toMatch(/token|eyJ/i);
    expect(outcome.challenge).toMatchObject({ outcome: "merged", target_profile_id: R.target });
    expect(outcome.disabled).toBe(0);
  });

  it("這個方向下 #665 的保留邏輯成立：合併後用新方式登入，沒有牧區的會員不會覆寫舊帳號", async () => {
    const target = await withRecovery({
      fn: async ({ tx, start, merge }) => {
        await start();
        await merge();
        return one(tx, `SELECT nlc_member_id, pastoral_zone FROM public.profiles WHERE id = $1`, [R.target]);
      }
    });
    expect(shouldKeepAccountMember({
      linkSource: "identity", existingProfile: target, sessionMemberId: R.sourceMember, sessionPastoralZone: ""
    })).toBe(true);
    // 反過來（舊併新）留下的是空帳號的會員、沒有牧區，#665 沒有東西可保留，所以這裡一定要新併舊
    expect(shouldKeepAccountMember({
      linkSource: "identity",
      existingProfile: { nlc_member_id: R.sourceMember, pastoral_zone: "" },
      sessionMemberId: R.targetMember,
      sessionPastoralZone: ""
    })).toBe(false);
  });

  it("重試：合併成功但回應沒送到，同一個 nonce 再呼叫回成功、不重做；其他組合用不了", async () => {
    await withRecovery({
      fn: async ({ tx, start, merge }) => {
        await start();
        await merge();
        expect(await merge()).toEqual({ ok: true, alreadyDone: true });
        expect(await merge({ source: "someone-else" })).toEqual({ ok: false, code: "challenge_invalid" });
        expect((await one(tx, `SELECT count(*)::int AS n FROM public.profile_merges`)).n).toBe(1);
      }
    });
  });

  it("空帳號收到的關心提醒和回報不算實質資料，會跟著搬過去", async () => {
    const moved = await withRecovery({
      prepare: async tx => {
        await tx.query(
          `INSERT INTO public.care_reminders (sender_id, recipient_id, reason, status, read_at, created_at)
           VALUES ($1, $2, 'care', 'read', '2026-10-02T01:00:00Z', '2026-10-01T01:00:00Z')`,
          [ids.admin, R.source]
        );
        await tx.query(`INSERT INTO public.issue_reports (user_id, category, description) VALUES ($1, 'bug', '我的計畫不見了')`, [R.source]);
      },
      fn: async ({ tx, start, merge }) => {
        expect(await start()).toEqual({ ok: true });
        expect(await merge()).toEqual({ ok: true });
        return {
          reminders: (await one(tx, `SELECT count(*)::int AS n FROM public.care_reminders WHERE recipient_id = $1`, [R.target])).n,
          reports: (await one(tx, `SELECT count(*)::int AS n FROM public.issue_reports WHERE user_id = $1`, [R.target])).n
        };
      }
    });
    expect(moved).toEqual({ reminders: 1, reports: 1 });
  });

  // #712：雲柱在首頁、所有人都能答，新帳號順手答一題不該讓自助找回永遠失敗
  const lightningQuestion = async (tx, riseDate = "2026-11-12") => (await tx.query(
    `INSERT INTO public.lightning_quiz_questions (rise_date, rise_time_start, rise_time_end, question_type, payload, answer_key, status)
     VALUES ($1, '07:00', '10:00', 'single', $2::jsonb, '0'::jsonb, 'published') RETURNING id`,
    [riseDate, JSON.stringify({ prompt: "題目", options: ["甲", "乙"] })]
  )).rows[0].id;
  const lightningAnswer = (tx, questionId, userId) => tx.query(
    `INSERT INTO public.lightning_quiz_attempts (question_id, user_id, completed_at, elapsed_ms, response, is_correct)
     VALUES ($1, $2, now(), 3000, '0'::jsonb, TRUE)`, [questionId, userId]
  );
  const lightningWeek = (tx, { entries = [], excluded = {} }) => tx.query(
    `INSERT INTO public.lightning_quiz_week_rankings (week_start, entries, excluded, display_days, display_until)
     VALUES ('2026-11-09', $1::jsonb, $2::jsonb, 1, '2026-11-16')`,
    [JSON.stringify(entries), JSON.stringify(excluded)]
  );

  it("空帳號答過雲柱也能找回，作答搬到舊帳號", async () => {
    const outcome = await withRecovery({
      prepare: async tx => {
        await lightningAnswer(tx, await lightningQuestion(tx, "2026-11-12"), R.source);
        await lightningAnswer(tx, await lightningQuestion(tx, "2026-11-13"), R.source);
        await lightningAnswer(tx, await lightningQuestion(tx, "2026-11-14"), R.target);
      },
      fn: async ({ tx, start, merge, challenge }) => {
        expect(await start()).toEqual({ ok: true });
        return {
          result: await merge(),
          attempts: (await one(tx, `SELECT count(*)::int AS n FROM public.lightning_quiz_attempts WHERE user_id = $1`, [R.target])).n,
          outcome: (await challenge()).outcome
        };
      }
    });
    expect(outcome).toEqual({ result: { ok: true }, attempts: 3, outcome: "merged" });
  });

  it("同一題兩個帳號都答過：不自動挑一筆留，擋下轉人工", async () => {
    await withRecovery({
      prepare: async tx => {
        const questionId = await lightningQuestion(tx);
        await lightningAnswer(tx, questionId, R.source);
        await lightningAnswer(tx, questionId, R.target);
      },
      fn: async ({ tx, start, merge, challenge, unmerged }) => {
        expect(await start()).toEqual({ ok: true });
        expect(await merge()).toEqual({ ok: false, code: "not_eligible" });
        expect(await challenge()).toMatchObject({ outcome: "lightning_quiz_conflict", target_profile_id: R.target });
        expect((await one(tx, `SELECT count(*)::int AS n FROM public.lightning_quiz_attempts WHERE user_id = $1`, [R.source])).n).toBe(1);
        expect(await unmerged()).toBe(true);
      }
    });
  });

  // #715：新帳號順手畫線、寫筆記、按讚，或會員中心把他標成小組長，都不該讓自助找回永遠失敗
  const highlight = (tx, userId, verse = 1, color = "#ffeb3b") => tx.query(
    `INSERT INTO public.highlights (user_id, book, chapter, verse, color) VALUES ($1, '創世記', 1, $2, $3)`, [userId, verse, color]
  );
  const verseNote = (tx, userId, verse = 1, content = "筆記") => tx.query(
    `INSERT INTO public.verse_notes (user_id, book, chapter, verse, content) VALUES ($1, '創世記', 1, $2, $3)`, [userId, verse, content]
  );
  const likeNote = async (tx, userId) => {
    const noteId = (await one(tx,
      `INSERT INTO public.devotional_notes (user_id, note_date, content) VALUES ($1, '2026-11-20', '靈修') RETURNING id`, [ids.other]
    )).id;
    await tx.query(`INSERT INTO public.devotional_likes (note_id, user_id) VALUES ($1, $2)`, [noteId, userId]);
    return noteId;
  };
  const countOf = async (tx, table, userId) =>
    (await one(tx, `SELECT count(*)::int AS n FROM public.${table} WHERE user_id = $1`, [userId])).n;

  it("空帳號畫過線、寫過經文筆記、按過讚也能找回，全部搬到舊帳號", async () => {
    const outcome = await withRecovery({
      prepare: async tx => {
        await highlight(tx, R.source, 1);
        await highlight(tx, R.target, 2);
        await verseNote(tx, R.source, 3, "新帳號的筆記");
        await verseNote(tx, R.target, 4, "舊帳號的筆記");
        await likeNote(tx, R.source);
      },
      fn: async ({ tx, start, merge, challenge }) => {
        expect(await start()).toEqual({ ok: true });
        return {
          result: await merge(),
          outcome: (await challenge()).outcome,
          highlights: await countOf(tx, "highlights", R.target),
          notes: await countOf(tx, "verse_notes", R.target),
          likes: await countOf(tx, "devotional_likes", R.target),
          leftOnSource: (await countOf(tx, "highlights", R.source)) + (await countOf(tx, "verse_notes", R.source))
            + (await countOf(tx, "devotional_likes", R.source))
        };
      }
    });
    expect(outcome).toEqual({ result: { ok: true }, outcome: "merged", highlights: 2, notes: 2, likes: 1, leftOnSource: 0 });
  });

  it("同一節兩邊都畫過線：照舊帳號的顏色，合併照常", async () => {
    const outcome = await withRecovery({
      prepare: async tx => {
        await highlight(tx, R.source, 1, "#000001");
        await highlight(tx, R.target, 1, "#000002");
      },
      fn: async ({ tx, start, merge }) => {
        await start();
        return {
          result: await merge(),
          colors: (await tx.query(`SELECT color FROM public.highlights WHERE user_id = $1`, [R.target])).rows.map(row => row.color)
        };
      }
    });
    expect(outcome).toEqual({ result: { ok: true }, colors: ["#000002"] });
  });

  it("同一節兩邊都寫過經文筆記：不自動丟掉任何一份，擋下轉人工", async () => {
    await withRecovery({
      prepare: async tx => {
        await verseNote(tx, R.source, 1, "新帳號的筆記");
        await verseNote(tx, R.target, 1, "舊帳號的筆記");
      },
      fn: async ({ tx, start, merge, challenge, unmerged }) => {
        expect(await start()).toEqual({ ok: true });
        expect(await merge()).toEqual({ ok: false, code: "not_eligible" });
        expect(await challenge()).toMatchObject({ outcome: "verse_note_conflict", target_profile_id: R.target });
        expect(await countOf(tx, "verse_notes", R.source)).toBe(1);
        expect(await unmerged()).toBe(true);
      }
    });
  });

  it("新帳號被會員中心標成小組長也能找回，舊帳號的角色不動", async () => {
    const outcome = await withRecovery({
      prepare: async tx => setRole(R.source, "group_leader")(tx),
      fn: async ({ tx, start, merge }) => {
        expect(await start()).toEqual({ ok: true });
        return {
          result: await merge(),
          role: (await one(tx,
            `SELECT r.code FROM public.profiles p JOIN public.role_definitions r ON r.id = p.role_id WHERE p.id = $1`, [R.target]
          )).code
        };
      }
    });
    expect(outcome).toEqual({ result: { ok: true }, role: "member" });
  });

  describe("事先檢查能不能找回（account_recovery_check）", () => {
    const check = (tx, sub = R.sourceSub) => (async () => {
      await tx.exec(`SET LOCAL ROLE service_role`);
      try {
        return (await tx.query(`SELECT public.account_recovery_check($1) AS r`, [sub])).rows[0].r;
      } finally {
        await tx.exec(`RESET ROLE`);
      }
    })();
    const challenges = async tx =>
      (await one(tx, `SELECT count(*)::int AS n FROM public.account_recovery_challenges WHERE source_profile_id = $1`, [R.source])).n;

    it("可以找回：eligible，不留 challenge、不算進頻率", async () => {
      await withRecovery({
        fn: async ({ tx, start }) => {
          for (let i = 0; i < 6; i++) expect(await check(tx)).toEqual({ ok: true, eligible: true });
          expect(await challenges(tx)).toBe(0);
          expect(await start()).toEqual({ ok: true });
        }
      });
    });

    it.each([
      ["來源有不屬於計畫的打卡", tx => tx.query(`INSERT INTO public.reading_logs (user_id, plan_id, book, chapter) VALUES ($1, NULL, '創世記', 1)`, [R.source])],
      ["來源是牧區長", tx => setRole(R.source, "zone_leader")(tx)],
      ["來源有委任範圍", setProfile(R.source, `managed_zones = '牧區 A-1'`)]
    ])("不能找回：%s → eligible false，回應不帶原因、不留 challenge", async (_label, prepare) => {
      await withRecovery({
        prepare,
        fn: async ({ tx }) => {
          expect(await check(tx)).toEqual({ ok: true, eligible: false });
          expect(await challenges(tx)).toBe(0);
        }
      });
    });

    it("sub 查無帳號：eligible false", async () => {
      await withRecovery({
        fn: async ({ tx }) => expect(await check(tx, "never-seen-sub")).toEqual({ ok: true, eligible: false })
      });
    });
  });

  const setRole =(id, code) => async tx => tx.query(`UPDATE public.profiles SET role_id = $2 WHERE id = $1`, [id, await roleId(tx, code)]);
  const addOrphanLog = tx => tx.query(`INSERT INTO public.reading_logs (user_id, plan_id, book, chapter) VALUES ($1, NULL, '創世記', 1)`, [R.source]);

  it.each([
    ["來源有計畫", tx => tx.query(
      `INSERT INTO public.reading_plans (user_id, global_plan_id, name, start_date, end_date, target_books)
       SELECT $1, id, name, start_date, end_date, target_books FROM public.global_plans WHERE id = $2`, [R.source, ids.plan])],
    ["來源有不屬於計畫的打卡", addOrphanLog],
    ["來源建立超過 30 天", setProfile(R.source, `created_at = now() - INTERVAL '31 days'`)],
    ["來源已停用", setProfile(R.source, `is_active = FALSE`)],
    ["來源是管理者", setRole(R.source, "admin")],
    ["來源是牧區長（能管理計畫）", setRole(R.source, "zone_leader")],
    ["來源有委任範圍", setProfile(R.source, `managed_zones = '牧區 A-1'`)],
    ["來源有兩個登入身分", tx => tx.query(`INSERT INTO public.user_identities (profile_id, provider, provider_user_id, is_primary) VALUES ($1, 'logto', 'recovery-sub-third', FALSE)`, [R.source])],
    ["來源在雲柱週排名的排除名單裡", async tx => {
      await lightningAnswer(tx, await lightningQuestion(tx), R.source);
      await lightningWeek(tx, { excluded: { "2026-11-12": [R.source] } });
    }],
    ["來源上過雲柱週排名（名單是快照，也會發兌換券）", async tx => {
      await lightningAnswer(tx, await lightningQuestion(tx), R.source);
      await lightningWeek(tx, { entries: [{ riseDate: "2026-11-12", winners: [{ rank: 1, userId: R.source, name: "會友", pastoralZone: "", elapsedMs: 3000 }] }] });
    }],
    ["之後新增的表也算實質資料（fail closed）", async tx => {
      await tx.exec(`CREATE TABLE public.recovery_future_table (user_id UUID REFERENCES public.profiles(id))`);
      await tx.query(`INSERT INTO public.recovery_future_table VALUES ($1)`, [R.source]);
    }]
  ])("開始就擋：%s", async (_label, prepare) => {
    await withRecovery({
      prepare,
      fn: async ({ start, merge, unmerged }) => {
        expect(await start()).toEqual({ ok: false, code: "not_eligible" });
        expect(await merge()).toEqual({ ok: false, code: "challenge_invalid" });
        expect(await unmerged()).toBe(true);
      }
    });
  });

  it.each([
    ["目標已停用", setProfile(R.target, `is_active = FALSE`)],
    ["目標是系統管理員", setRole(R.target, "admin")],
    ["目標是牧者", setRole(R.target, "pastor")],
    ["目標是牧區長", setRole(R.target, "zone_leader")],
    ["目標有委任範圍", setProfile(R.target, `managed_regions = '大區 A'`)],
    ["目標比來源新", setProfile(R.target, `created_at = now()`)],
    ["目標沒有任何計畫", tx => tx.query(`DELETE FROM public.reading_plans WHERE user_id = $1`, [R.target])],
    ["目標已經被併掉", tx => tx.query(`INSERT INTO public.profile_merges (source_profile_id, target_profile_id, report) VALUES ($1, $2, '{}')`, [R.target, ids.other])]
  ])("合併時才擋，而且用掉 challenge：%s", async (_label, prepare) => {
    await withRecovery({
      fn: async ({ tx, start, merge, challenge, unmerged }) => {
        expect(await start()).toEqual({ ok: true });
        await prepare(tx);
        expect(await merge()).toEqual({ ok: false, code: "not_eligible" });
        expect((await challenge()).consumed_at).not.toBeNull();
        expect(await merge()).toEqual({ ok: false, code: "challenge_invalid" });
        expect(await unmerged()).toBe(true);
      }
    });
  });

  it("開始之後來源才有了資料：合併時重查，一樣擋", async () => {
    await withRecovery({
      fn: async ({ tx, start, merge, unmerged }) => {
        await start();
        await addOrphanLog(tx);
        expect(await merge()).toEqual({ ok: false, code: "not_eligible" });
        expect(await unmerged()).toBe(true);
      }
    });
  });

  it("兩個 token 是同一個帳號：回 same_account，什麼都不動", async () => {
    await withRecovery({
      fn: async ({ start, merge, unmerged }) => {
        await start();
        expect(await merge({ target: R.sourceSub })).toEqual({ ok: false, code: "same_account" });
        expect(await unmerged()).toBe(true);
      }
    });
  });

  it("challenge 綁定來源帳號：沒開始過、別人的、用過的、過期的都不行", async () => {
    await withRecovery({
      fn: async ({ tx, start, merge, unmerged }) => {
        expect(await merge()).toEqual({ ok: false, code: "challenge_invalid" });

        await start();
        expect(await merge({ source: "not-the-one-who-started" })).toEqual({ ok: false, code: "challenge_invalid" });
        expect(await merge()).toEqual({ ok: false, code: "challenge_invalid" });

        const expiring = "b".repeat(64);
        await start(expiring);
        await tx.query(`UPDATE public.account_recovery_challenges SET expires_at = now() - INTERVAL '1 second' WHERE nonce_hash = $1`, [expiring]);
        expect(await merge({ nonce: expiring })).toEqual({ ok: false, code: "challenge_invalid" });

        expect(await unmerged()).toBe(true);
      }
    });
  });

  it("auth_time 必填，而且要晚於 challenge：沒給、比它舊、和它同時都不行，用過就失效", async () => {
    await withRecovery({
      fn: async ({ start, merge, challenge, unmerged }) => {
        for (const [nonce, authTime, outcome] of [
          ["d".repeat(64), () => null, "target_auth_time_missing"],
          ["e".repeat(64), () => new Date(Date.now() - 3600 * 1000).toISOString(), "target_login_stale"],
          ["f".repeat(64), created => created, "target_login_stale"]
        ]) {
          await start(nonce);
          const issued = (await challenge(nonce)).created_at;
          expect(await merge({ nonce, authTime: authTime(issued) })).toEqual({ ok: false, code: "not_eligible" });
          expect((await challenge(nonce)).outcome).toBe(outcome);
          expect(await merge({ nonce })).toEqual({ ok: false, code: "challenge_invalid" });
        }
        expect(await unmerged()).toBe(true);
      }
    });
  });

  describe("牧區", () => {
    const zones = (source, target) => async tx => {
      await setProfile(R.source, `pastoral_zone = '${source}'`)(tx);
      await setProfile(R.target, `pastoral_zone = '${target}'`)(tx);
    };

    it("兩邊都有而且不同：最可能是不同的人，拒絕，用固定代碼", async () => {
      await withRecovery({
        prepare: zones("牧區 B-2", "牧區 A-1"),
        fn: async ({ start, merge, challenge, unmerged }) => {
          expect(await start()).toEqual({ ok: true });
          expect(await merge()).toEqual({ ok: false, code: "not_eligible" });
          expect((await challenge()).outcome).toBe("pastoral_zone_mismatch");
          expect(await unmerged()).toBe(true);
        }
      });
    });

    it("開始之後才變成不同：用合併當下重查的值", async () => {
      await withRecovery({
        fn: async ({ tx, start, merge, unmerged }) => {
          await start();
          await zones("牧區 B-2", "牧區 A-1")(tx);
          expect(await merge()).toEqual({ ok: false, code: "not_eligible" });
          expect(await unmerged()).toBe(true);
        }
      });
    });

    it.each([
      ["牧區相同（前後空白不算不同）", " 牧區 A-1 ", "牧區 A-1"],
      ["只有來源有（會員中心已核准的本人）", "牧區 B-2", ""],
      ["只有目標有", "", "牧區 A-1"],
      ["只有空白不算有", "   ", "牧區 A-1"]
    ])("%s：允許", async (_label, source, target) => {
      await withRecovery({
        prepare: zones(source, target),
        fn: async ({ start, merge }) => {
          await start();
          expect(await merge()).toEqual({ ok: true });
        }
      });
    });
  });

  it("合併當下還在跑的 nlc-session 晚到：身分導回目標，來源維持停用，不影響其他帳號", async () => {
    await withRecovery({
      fn: async ({ tx, start, merge }) => {
        await start();
        await merge();
        // nlc-session 合併前查到來源，合併後才寫入：upsert 帶著來源的 ID 和啟用狀態
        await tx.query(
          `UPDATE public.profiles SET is_active = TRUE, email = 'new@example.invalid', nlc_member_id = $2 WHERE id = $1`,
          [R.source, R.sourceMember]
        );
        await tx.query(
          `INSERT INTO public.user_identities (profile_id, provider, provider_user_id, is_primary)
           VALUES ($1, 'logto', $2, TRUE)
           ON CONFLICT (provider, provider_user_id) DO UPDATE SET profile_id = EXCLUDED.profile_id, is_primary = EXCLUDED.is_primary`,
          [R.source, R.sourceSub]
        );
        expect(await one(tx, `SELECT profile_id, is_primary FROM public.user_identities WHERE provider_user_id = $1`, [R.sourceSub]))
          .toEqual({ profile_id: R.target, is_primary: false });
        expect(await one(tx, `SELECT is_active, email, nlc_member_id FROM public.profiles WHERE id = $1`, [R.source]))
          .toEqual({ is_active: false, email: null, nlc_member_id: null });
        // 被併掉的帳號才會被導回：一般帳號停用再啟用、搬身分都照舊
        await tx.query(`UPDATE public.profiles SET is_active = FALSE WHERE id = $1`, [ids.other]);
        await tx.query(`UPDATE public.profiles SET is_active = TRUE WHERE id = $1`, [ids.other]);
        expect((await one(tx, `SELECT is_active FROM public.profiles WHERE id = $1`, [ids.other])).is_active).toBe(true);
        await tx.query(`UPDATE public.user_identities SET profile_id = $1 WHERE provider_user_id = $2`, [ids.other, R.targetSub]);
        expect((await one(tx, `SELECT profile_id FROM public.user_identities WHERE provider_user_id = $1`, [R.targetSub])).profile_id).toBe(ids.other);
      }
    });
  });

  it("目標的 sub 查無帳號：not_eligible，回應不說是哪一個條件", async () => {
    await withRecovery({
      fn: async ({ start, merge, unmerged }) => {
        await start();
        expect(await merge({ target: "never-seen-sub" })).toEqual({ ok: false, code: "not_eligible" });
        expect(await unmerged()).toBe(true);
      }
    });
  });

  it("頻率限制：一小時 5 次（被拒絕的也算），開新的舊的就失效", async () => {
    const nonce = i => String(i).repeat(64);
    await withRecovery({
      fn: async ({ tx, start, merge }) => {
        for (let i = 1; i <= 5; i++) expect(await start(nonce(i))).toEqual({ ok: true });
        expect(await start(nonce(6))).toEqual({ ok: false, code: "rate_limited" });
        expect(await merge({ nonce: nonce(1) })).toEqual({ ok: false, code: "challenge_invalid" });
        const rows = (await tx.query(`SELECT outcome FROM public.account_recovery_challenges WHERE source_profile_id = $1`, [R.source])).rows;
        expect(rows).toHaveLength(5);
        expect(rows.filter(row => row.outcome === "superseded")).toHaveLength(4);
      }
    });
    await withRecovery({
      prepare: addOrphanLog,
      fn: async ({ start }) => {
        for (let i = 1; i <= 5; i++) expect(await start(nonce(i))).toEqual({ ok: false, code: "not_eligible" });
        expect(await start(nonce(6))).toEqual({ ok: false, code: "rate_limited" });
      }
    });
  });

  const failMergeWith = sqlstate => tx => tx.exec(`
    CREATE FUNCTION public.recovery_test_fail() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN RAISE EXCEPTION 'injected' USING ERRCODE = '${sqlstate}'; END; $f$;
    CREATE TRIGGER recovery_test_fail BEFORE INSERT ON public.profile_merges
    FOR EACH ROW EXECUTE FUNCTION public.recovery_test_fail();
  `);

  it("等不到鎖：回 busy、整筆回滾、觸發器恢復、challenge 留著可以重試", async () => {
    await withRecovery({
      prepare: failMergeWith("55P03"),
      fn: async ({ tx, start, merge, challenge, unmerged }) => {
        await start();
        expect(await merge()).toEqual({ ok: false, code: "busy" });
        expect((await challenge()).consumed_at).toBeNull();
        expect(await unmerged()).toBe(true);
        expect(await disabledProfileTriggers(tx)).toBe(0);

        await tx.exec(`DROP TRIGGER recovery_test_fail ON public.profile_merges`);
        expect(await merge()).toEqual({ ok: true });
      }
    });
  });

  it("合併中途出錯：回 merge_failed、整筆回滾，錯誤原因只記 SQLSTATE", async () => {
    await withRecovery({
      prepare: failMergeWith("XX999"),
      fn: async ({ start, merge, challenge, unmerged }) => {
        await start();
        expect(await merge()).toEqual({ ok: false, code: "merge_failed" });
        expect((await challenge()).outcome).toBe("merge_failed:XX999");
        expect(await unmerged()).toBe(true);
      }
    });
  });

  it("函式只給 service_role，challenge 表連 service_role 都不能直接讀", async () => {
    const rows = (await db.query(
      `SELECT p.proname,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
              has_function_privilege('service_role', p.oid, 'EXECUTE') AS service
       FROM pg_proc p WHERE p.proname LIKE 'account_recovery_%' OR p.proname IN ('keep_identity_on_merge_target', 'keep_merged_profile_inactive')`
    )).rows;
    expect(rows.map(row => row.proname).sort()).toEqual([
      "account_recovery_check", "account_recovery_merge", "account_recovery_source_refusal", "account_recovery_start", "account_recovery_target_refusal",
      "keep_identity_on_merge_target", "keep_merged_profile_inactive"
    ]);
    rows.forEach(row => expect(row, row.proname).toMatchObject({ anon: false, authenticated: false, service: true }));
    const table = (await db.query(
      `SELECT has_table_privilege('anon', 'public.account_recovery_challenges', 'SELECT') AS anon,
              has_table_privilege('authenticated', 'public.account_recovery_challenges', 'SELECT') AS authenticated,
              has_table_privilege('service_role', 'public.account_recovery_challenges', 'SELECT') AS service`
    )).rows[0];
    expect(table).toEqual({ anon: false, authenticated: false, service: false });
  });
});

describe("帶隊進下一個月（get_reading_team_carryover_offer／carry_reading_teams_to_stage，#659）", () => {
  // #639 在 global_plans 加了 source_plan_id 欄位，跟兩支函式裡同名的變數撞名，
  // offer 從此對每個人都報 42702 ambiguous，隊長永遠看不到帶隊按鈕。
  // 自己建上個月／這個月兩張階段計畫，日期跟著今天算：階段結束後名單不能再動（0163），
  // 用固定日期的月度期末賽，過了那個月測試就會壞。
  const OCT = "70000000-0000-4000-8000-000000000610";
  const NOV = "70000000-0000-4000-8000-000000000611";
  const CAMPAIGN = "70000000-0000-4000-8000-000000000600";
  const TEAM = "70000000-0000-4000-8000-000000000659";
  const offerFor = async (tx, actorId) =>
    (await tx.query(`SELECT public.get_reading_team_carryover_offer($1, $2) AS offer`, [NOV, actorId])).rows[0].offer;
  const seedOctoberTeam = async tx => {
    await tx.query(
      `INSERT INTO public.global_plans (id, name, start_date, end_date, target_books, is_hidden, plan_kind, rules) VALUES
         ($1, '上個月', CURRENT_DATE - 20, CURRENT_DATE + 10, ARRAY['利未記'], FALSE, 'church_campaign_stage', jsonb_build_object('parentCampaignId', $3::text)),
         ($2, '這個月', CURRENT_DATE - 5,  CURRENT_DATE + 30, ARRAY['民數記'], FALSE, 'church_campaign_stage', jsonb_build_object('parentCampaignId', $3::text))`,
      [OCT, NOV, CAMPAIGN]
    );
    await tx.query(
      `INSERT INTO public.reading_teams (id, global_plan_id, division, name, captain_id, invite_code)
       VALUES ($1, $2, 3, '十月隊', $3, 'CARRY65901')`,
      [TEAM, OCT, ids.member]
    );
    await tx.query(
      `INSERT INTO public.reading_team_members (team_id, global_plan_id, division, user_id, member_role)
       VALUES ($1, $2, 3, $3, 'captain'), ($1, $2, 3, $4, 'member')`,
      [TEAM, OCT, ids.member, ids.other]
    );
  };

  it("上個月的隊長查得到可以帶的隊伍", async () => {
    const offer = await asService(async tx => {
      await seedOctoberTeam(tx);
      return offerFor(tx, ids.member);
    });
    expect(offer).toMatchObject({ eligible: true, sourcePlanId: OCT, targetPlanId: NOV });
    expect(offer.teams).toEqual([expect.objectContaining({ sourceTeamId: TEAM, name: "十月隊", division: 3, memberCount: 2 })]);
  });

  it("隊員（不是隊長）沒有可帶的隊伍", async () => {
    const offer = await asService(async tx => {
      await seedOctoberTeam(tx);
      return offerFor(tx, ids.other);
    });
    expect(offer).toMatchObject({ eligible: false, teams: [] });
  });

  it("帶隊後隊長和隊員都進了下個月的同一支隊伍，offer 不再列這一組", async () => {
    const outcome = await asService(async tx => {
      await seedOctoberTeam(tx);
      await tx.query(`SELECT public.carry_reading_teams_to_stage($1, $2, 3)`, [NOV, ids.member]);
      const members = (await tx.query(
        `SELECT user_id, member_role FROM public.reading_team_members WHERE global_plan_id = $1 ORDER BY member_role`, [NOV]
      )).rows;
      return { members, offer: await offerFor(tx, ids.member) };
    });
    expect(outcome.members).toEqual([
      { user_id: ids.member, member_role: "captain" },
      { user_id: ids.other, member_role: "member" }
    ]);
    expect(outcome.offer).toMatchObject({ eligible: false, teams: [] });
  });
});

describe("月初隊伍接不上：帶隊狀態、隊員接手、補帶、重名（#678）", () => {
  const SOURCE = "70000000-0000-4000-8000-000000000780";
  const TARGET = "70000000-0000-4000-8000-000000000781";
  const CAMPAIGN = "70000000-0000-4000-8000-000000000770";
  const TEAM = "70000000-0000-4000-8000-000000000678";
  const OTHER_TARGET_TEAM = "70000000-0000-4000-8000-000000000679";
  const THIRD = "20000000-0000-4000-8000-000000000678";
  const OUTSIDER = "20000000-0000-4000-8000-000000000679";
  const CAPTAIN = ids.member;
  const MATE = ids.other;
  // 跟 RPC 同一個「今天」：接手時間以台北日期算，CI 跑在 UTC，邊界才不會差一天。
  const TAIPEI_TODAY = `(now() AT TIME ZONE 'Asia/Taipei')::date`;

  const addProfile = (tx, id, name) => tx.query(
    `INSERT INTO public.profiles (id, name, role_id, great_region, pastoral_zone, is_active)
     SELECT $1, $2, role_id, great_region, pastoral_zone, TRUE FROM public.profiles WHERE id = $3`,
    [id, name, MATE]
  );
  // 上個月 3 人隊：隊長、隊友、第三位。targetStartedDaysAgo：這個月開始幾天了。
  const seed = async (tx, { targetStartedDaysAgo = 5, teamName = "十月隊" } = {}) => {
    await addProfile(tx, THIRD, "測試會友 0678");
    await addProfile(tx, OUTSIDER, "測試會友 0679");
    await tx.query(
      `INSERT INTO public.global_plans (id, name, start_date, end_date, target_books, is_hidden, plan_kind, rules) VALUES
         ($1, '上個月', ${TAIPEI_TODAY} - 40, ${TAIPEI_TODAY} + 10, ARRAY['利未記'], FALSE, 'church_campaign_stage', jsonb_build_object('parentCampaignId', $3::text)),
         ($2, '這個月', ${TAIPEI_TODAY} - $4::int, ${TAIPEI_TODAY} + 25, ARRAY['民數記'], FALSE, 'church_campaign_stage', jsonb_build_object('parentCampaignId', $3::text))`,
      [SOURCE, TARGET, CAMPAIGN, targetStartedDaysAgo]
    );
    await tx.query(
      `INSERT INTO public.reading_teams (id, global_plan_id, division, name, captain_id, invite_code)
       VALUES ($1, $2, 3, $3, $4, 'CARRY67801')`,
      [TEAM, SOURCE, teamName, CAPTAIN]
    );
    await tx.query(
      `INSERT INTO public.reading_team_members (team_id, global_plan_id, division, user_id, member_role)
       VALUES ($1, $2, 3, $3, 'captain'), ($1, $2, 3, $4, 'member'), ($1, $2, 3, $5, 'member')`,
      [TEAM, SOURCE, CAPTAIN, MATE, THIRD]
    );
  };
  // 目標計畫裡已經有一支隊（別人建的，或隊長自己重建的）。
  const addTargetTeam = async (tx, { captainId, name, memberIds = [] }) => {
    await tx.query(
      `INSERT INTO public.reading_teams (id, global_plan_id, division, name, captain_id, invite_code)
       VALUES ($1, $2, 3, $3, $4, 'CARRY67802')`,
      [OTHER_TARGET_TEAM, TARGET, name, captainId]
    );
    await tx.query(
      `INSERT INTO public.reading_team_members (team_id, global_plan_id, division, user_id, member_role)
       VALUES ($1, $2, 3, $3, 'captain')`,
      [OTHER_TARGET_TEAM, TARGET, captainId]
    );
    for (const userId of memberIds) {
      await tx.query(
        `INSERT INTO public.reading_team_members (team_id, global_plan_id, division, user_id, member_role)
         VALUES ($1, $2, 3, $3, 'member')`,
        [OTHER_TARGET_TEAM, TARGET, userId]
      );
    }
  };
  const statusOf = async (tx, actorId) =>
    (await tx.query(`SELECT public.get_reading_team_carry_status($1) AS status`, [actorId])).rows[0].status;
  const carry = async (tx, actorId, teamName = null) =>
    (await tx.query(
      `SELECT public.carry_reading_teams_to_stage(p_target_global_plan_id => $1, p_actor_id => $2, p_division => 3, p_team_name => $3) AS result`,
      [TARGET, actorId, teamName]
    )).rows[0].result;
  const takeOver = async (tx, actorId, teamName = null) =>
    (await tx.query(`SELECT public.take_over_reading_team_carry($1, $2, $3, $4) AS result`, [TARGET, TEAM, teamName, actorId])).rows[0].result;
  const backfill = async (tx, actorId) =>
    (await tx.query(`SELECT public.backfill_reading_team_from_source($1, $2, $3) AS result`, [TARGET, TEAM, actorId])).rows[0].result;
  const joinCarried = async (tx, actorId) =>
    (await tx.query(`SELECT public.join_carried_reading_team($1, $2, $3) AS result`, [TARGET, TEAM, actorId])).rows[0].result;
  const rosterOf = async (tx, teamId) => (await tx.query(
    `SELECT user_id, member_role FROM public.reading_team_members WHERE team_id = $1 ORDER BY member_role, user_id`, [teamId]
  )).rows;
  const carriedTeam = async tx => (await tx.query(
    `SELECT * FROM public.reading_teams WHERE global_plan_id = $1 AND carried_from_team_id = $2`, [TARGET, TEAM]
  )).rows[0];
  const enrolled = async (tx, userId) => (await tx.query(
    `SELECT 1 FROM public.reading_plans WHERE user_id = $1 AND global_plan_id = $2`, [userId, TARGET]
  )).rows.length > 0;

  describe("重名（第 6 點）", () => {
    it("原隊名被別隊用走：帶隊不會失敗，回報要改名，什麼都沒寫入", async () => {
      const outcome = await asService(async tx => {
        await seed(tx);
        await addTargetTeam(tx, { captainId: OUTSIDER, name: "十月隊" });
        return { result: await carry(tx, CAPTAIN), team: await carriedTeam(tx), captainEnrolled: await enrolled(tx, CAPTAIN) };
      });
      expect(outcome.result.teams).toEqual([]);
      expect(outcome.result.skippedTeams).toEqual([expect.objectContaining({ sourceTeamId: TEAM, reason: "duplicate_team_name" })]);
      expect(outcome.team).toBeUndefined();
      expect(outcome.captainEnrolled).toBe(false);
    });

    it("換一個隊名就能帶隊", async () => {
      const outcome = await asService(async tx => {
        await seed(tx);
        await addTargetTeam(tx, { captainId: OUTSIDER, name: "十月隊" });
        const result = await carry(tx, CAPTAIN, "十一月隊");
        const team = await carriedTeam(tx);
        return { result, team, roster: await rosterOf(tx, team.id) };
      });
      expect(outcome.team).toMatchObject({ name: "十一月隊", captain_id: CAPTAIN, status: "ready" });
      expect(outcome.roster).toHaveLength(3);
    });

    it("新隊名也重複：再要求改名一次；不安全的隊名直接拒絕", async () => {
      const outcome = await asService(async tx => {
        await seed(tx);
        await addTargetTeam(tx, { captainId: OUTSIDER, name: "十月隊" });
        return carry(tx, CAPTAIN, "  十月隊 ");
      });
      expect(outcome.skippedTeams[0]).toMatchObject({ reason: "duplicate_team_name" });
      await expect(asService(async tx => {
        await seed(tx);
        return carry(tx, CAPTAIN, "<b>壞名字</b>");
      })).rejects.toThrow(/invalid_team_name/);
    });

    it("接手時原隊名重複：要求改名，沒有留下半套的隊伍", async () => {
      await expect(asService(async tx => {
        await seed(tx);
        await addTargetTeam(tx, { captainId: CAPTAIN, name: "十月隊" });
        return takeOver(tx, MATE);
      })).rejects.toThrow(/duplicate_team_name/);
      const outcome = await asService(async tx => {
        await seed(tx);
        await addTargetTeam(tx, { captainId: CAPTAIN, name: "十月隊" });
        await takeOver(tx, MATE, "接手隊");
        return carriedTeam(tx);
      });
      expect(outcome).toMatchObject({ name: "接手隊", captain_id: MATE });
    });
  });

  describe("原隊長回來（第 4 點）", () => {
    it("隊伍已被帶入：帶隊回報已由誰帶入，不假裝成功，也不把原隊長加進去", async () => {
      const outcome = await asService(async tx => {
        await seed(tx);
        await takeOver(tx, MATE);
        const team = await carriedTeam(tx);
        return { result: await carry(tx, CAPTAIN), roster: await rosterOf(tx, team.id) };
      });
      expect(outcome.result.teams[0]).toMatchObject({
        sourceTeamId: TEAM,
        alreadyCarried: true,
        actorIsMember: false,
        carriedByName: "測試會友 0002",
        hasVacancy: true
      });
      expect(outcome.roster.map(row => row.user_id)).not.toContain(CAPTAIN);
    });

    it("帶隊狀態也顯示已由誰帶入，有空位時可以一鍵加入，加入後就不再列出", async () => {
      const outcome = await asService(async tx => {
        await seed(tx);
        await takeOver(tx, MATE);
        const before = await statusOf(tx, CAPTAIN);
        const joined = await joinCarried(tx, CAPTAIN);
        const team = await carriedTeam(tx);
        return { before, joined, team, roster: await rosterOf(tx, team.id), after: await statusOf(tx, CAPTAIN), plan: await enrolled(tx, CAPTAIN) };
      });
      expect(outcome.before.teams).toEqual([expect.objectContaining({
        state: "carried", role: "captain", carriedByName: "測試會友 0002", hasVacancy: true
      })]);
      expect(outcome.joined).toMatchObject({ teamId: outcome.team.id, memberCount: 3 });
      expect(outcome.roster).toContainEqual({ user_id: CAPTAIN, member_role: "member" });
      expect(outcome.team.status).toBe("ready");
      expect(outcome.plan).toBe(true);
      expect(outcome.after.teams).toEqual([]);
    });

    it("隊伍額滿時不能一鍵加入", async () => {
      await expect(asService(async tx => {
        await seed(tx);
        await takeOver(tx, MATE);
        const team = await carriedTeam(tx);
        await tx.query(
          `INSERT INTO public.reading_team_members (team_id, global_plan_id, division, user_id, member_role) VALUES ($1, $2, 3, $3, 'member')`,
          [team.id, TARGET, OUTSIDER]
        );
        await tx.query(`UPDATE public.reading_teams SET status = 'ready' WHERE id = $1`, [team.id]);
        const status = await statusOf(tx, CAPTAIN);
        expect(status.teams[0]).toMatchObject({ state: "carried", hasVacancy: false });
        return joinCarried(tx, CAPTAIN);
      })).rejects.toThrow(/reading_team_full/);
    });

    it("不是這支隊的原隊員不能一鍵加入", async () => {
      await expect(asService(async tx => {
        await seed(tx);
        await takeOver(tx, MATE);
        return joinCarried(tx, OUTSIDER);
      })).rejects.toThrow(/team_join_carried_member_required/);
    });
  });

  describe("帶隊狀態（第 1～3 點）", () => {
    it("隊長還沒加入新計畫也看得到可以帶隊，名單列出會帶入的人", async () => {
      const status = await asService(async tx => {
        await seed(tx);
        return statusOf(tx, CAPTAIN);
      });
      expect(status.teams).toHaveLength(1);
      expect(status.teams[0]).toMatchObject({
        state: "carry",
        role: "captain",
        targetPlanId: TARGET,
        sourcePlanId: SOURCE,
        sourceTeamId: TEAM,
        name: "十月隊",
        division: 3,
        memberCount: 3,
        carried: false,
        captainJoinedTarget: false
      });
      expect(status.teams[0].roster.map(row => row.userId).sort()).toEqual([MATE, THIRD].sort());
      expect(status.teams[0].roster.every(row => row.reason === null)).toBe(true);
    });

    it("隊員看到隊長還沒帶隊；未滿 3 天不能接手，回傳可接手的日期", async () => {
      const status = await asService(async tx => {
        await seed(tx, { targetStartedDaysAgo: 2 });
        const opensOn = (await tx.query(`SELECT (${TAIPEI_TODAY} + 1)::text AS day`)).rows[0].day;
        return { ...(await statusOf(tx, MATE)), opensOn };
      });
      expect(status.teams[0]).toMatchObject({
        state: "waiting",
        role: "member",
        captainId: CAPTAIN,
        captainName: "測試會友 0001",
        canTakeover: false,
        takeoverOpensOn: status.opensOn,
        reminderSentToday: false
      });
    });

    it("隊長加入新計畫（個人讀經）後，隊員看得到隊長已加入", async () => {
      const status = await asService(async tx => {
        await seed(tx);
        await tx.query(
          `INSERT INTO public.reading_plans (user_id, global_plan_id, name, start_date, end_date, target_books, is_fixed)
           SELECT $1, id, name, start_date, end_date, target_books, TRUE FROM public.global_plans WHERE id = $2`,
          [CAPTAIN, TARGET]
        );
        return statusOf(tx, MATE);
      });
      expect(status.teams[0]).toMatchObject({ captainJoinedTarget: true, canTakeover: true });
    });

    it("這個月同組別已經有隊的隊員不列出；帶入後全隊都不再列出", async () => {
      const outcome = await asService(async tx => {
        await seed(tx);
        await addTargetTeam(tx, { captainId: OUTSIDER, name: "別隊", memberIds: [THIRD] });
        const third = await statusOf(tx, THIRD);
        await carry(tx, CAPTAIN);
        return { third, captain: await statusOf(tx, CAPTAIN), mate: await statusOf(tx, MATE) };
      });
      expect(outcome.third.teams).toEqual([]);
      expect(outcome.captain.teams).toEqual([]);
      expect(outcome.mate.teams).toEqual([]);
    });

    it("沒有上個月隊伍的人、隱藏或已結束的階段都不列出", async () => {
      const outcome = await asService(async tx => {
        await seed(tx);
        const outsider = await statusOf(tx, OUTSIDER);
        await tx.query(`UPDATE public.global_plans SET is_hidden = TRUE WHERE id = $1`, [TARGET]);
        const hidden = await statusOf(tx, CAPTAIN);
        await tx.query(`UPDATE public.global_plans SET is_hidden = FALSE, end_date = ${TAIPEI_TODAY} - 1 WHERE id = $1`, [TARGET]);
        const ended = await statusOf(tx, CAPTAIN);
        return { outsider, hidden, ended };
      });
      expect(outcome.outsider.teams).toEqual([]);
      expect(outcome.hidden.teams).toEqual([]);
      expect(outcome.ended.teams).toEqual([]);
    });

    it("提醒隊長一天一次，沿用隊友提醒；傳過後狀態顯示今天已提醒", async () => {
      const send = (tx, actorId) => tx.query(
        `SELECT public.send_reading_team_reminder($1, $2, 'care', '提醒帶隊', $3, $4)`,
        [TEAM, CAPTAIN, SOURCE, actorId]
      );
      const status = await asService(async tx => {
        await seed(tx);
        await send(tx, MATE);
        return statusOf(tx, MATE);
      });
      expect(status.teams[0].reminderSentToday).toBe(true);
      await expect(asService(async tx => {
        await seed(tx);
        await send(tx, MATE);
        await send(tx, MATE);
      })).rejects.toThrow(/team_reminder_daily_limit/);
    });
  });

  describe("隊員接手（第 4 點）", () => {
    it("開始未滿 3 天不能接手", async () => {
      await expect(asService(async tx => {
        await seed(tx, { targetStartedDaysAgo: 2 });
        return takeOver(tx, MATE);
      })).rejects.toThrow(/team_takeover_not_open/);
    });

    it("開始滿 3 天：接手者當新隊長，其他隊員帶入，原隊長不在新隊也不會被加入計畫", async () => {
      const outcome = await asService(async tx => {
        await seed(tx, { targetStartedDaysAgo: 3 });
        const statusBefore = await statusOf(tx, MATE);
        const result = await takeOver(tx, MATE);
        const team = await carriedTeam(tx);
        return {
          statusBefore, result, team,
          roster: await rosterOf(tx, team.id),
          enrolled: { mate: await enrolled(tx, MATE), third: await enrolled(tx, THIRD), captain: await enrolled(tx, CAPTAIN) }
        };
      });
      expect(outcome.statusBefore.teams[0]).toMatchObject({ state: "waiting", canTakeover: true });
      expect(outcome.statusBefore.teams[0].roster.map(row => row.userId)).toEqual([THIRD]);
      expect(outcome.team).toMatchObject({ captain_id: MATE, name: "十月隊", status: "forming", carried_from_team_id: TEAM });
      expect(outcome.roster.sort((a, b) => a.member_role.localeCompare(b.member_role))).toEqual([
        { user_id: MATE, member_role: "captain" },
        { user_id: THIRD, member_role: "member" }
      ]);
      expect(outcome.enrolled).toEqual({ mate: true, third: true, captain: false });
      expect(outcome.result.teams[0]).toMatchObject({ teamId: outcome.team.id, memberCount: 2, skippedMembers: [] });
    });

    it("先按先贏：後按的人已被帶入，回報已在隊上，沒有第二支隊", async () => {
      const outcome = await asService(async tx => {
        await seed(tx);
        await takeOver(tx, MATE);
        const second = await takeOver(tx, THIRD);
        const count = (await tx.query(
          `SELECT COUNT(*)::int AS n FROM public.reading_teams WHERE global_plan_id = $1`, [TARGET]
        )).rows[0].n;
        return { second, count };
      });
      expect(outcome.count).toBe(1);
      expect(outcome.second.teams[0]).toMatchObject({ alreadyCarried: true, actorIsMember: true });
    });

    it("已在別隊或不符合加入條件的隊員略過並列出", async () => {
      const noZone = await asService(async tx => {
        await seed(tx);
        await tx.query(`UPDATE public.profiles SET pastoral_zone = '' WHERE id = $1`, [THIRD]);
        return takeOver(tx, MATE);
      });
      expect(noZone.teams[0].skippedMembers).toEqual([
        { userId: THIRD, name: "測試會友 0678", reason: "plan_requires_pastoral_zone" }
      ]);
      const inOther = await asService(async tx => {
        await seed(tx);
        await addTargetTeam(tx, { captainId: OUTSIDER, name: "別隊", memberIds: [THIRD] });
        return takeOver(tx, MATE);
      });
      expect(inOther.teams[0].skippedMembers).toEqual([
        { userId: THIRD, name: "測試會友 0678", reason: "already_in_target_team" }
      ]);
    });

    it("隊長已經重建隊伍時仍可接手，隊長的隊不受影響", async () => {
      const outcome = await asService(async tx => {
        await seed(tx);
        await addTargetTeam(tx, { captainId: CAPTAIN, name: "隊長新隊" });
        const status = await statusOf(tx, MATE);
        await takeOver(tx, MATE);
        const team = await carriedTeam(tx);
        return { status, roster: await rosterOf(tx, team.id), captainTeam: await rosterOf(tx, OTHER_TARGET_TEAM) };
      });
      expect(outcome.status.teams[0]).toMatchObject({ state: "waiting", canTakeover: true });
      expect(outcome.roster.map(row => row.user_id).sort()).toEqual([MATE, THIRD].sort());
      expect(outcome.captainTeam).toEqual([{ user_id: CAPTAIN, member_role: "captain" }]);
    });

    it("只有原隊員能接手；原隊長請走帶隊；已在同組別有隊的人不能接手", async () => {
      await expect(asService(async tx => {
        await seed(tx);
        return takeOver(tx, OUTSIDER);
      })).rejects.toThrow(/team_takeover_member_required/);
      await expect(asService(async tx => {
        await seed(tx);
        return takeOver(tx, CAPTAIN);
      })).rejects.toThrow(/team_takeover_member_required/);
      await expect(asService(async tx => {
        await seed(tx);
        await addTargetTeam(tx, { captainId: OUTSIDER, name: "別隊", memberIds: [MATE] });
        return takeOver(tx, MATE);
      })).rejects.toThrow(/already_in_plan_division/);
    });

    it("接手者還沒設定牧區：不能接手", async () => {
      await expect(asService(async tx => {
        await seed(tx);
        await tx.query(`UPDATE public.profiles SET pastoral_zone = '' WHERE id = $1`, [MATE]);
        return takeOver(tx, MATE);
      })).rejects.toThrow(/plan_requires_pastoral_zone/);
    });
  });

  describe("補帶（第 5 點）", () => {
    it("隊長自己的隊還有空位：補進上月隊員，標成來源隊伍的延續，之後不能再被接手", async () => {
      const outcome = await asService(async tx => {
        await seed(tx);
        await addTargetTeam(tx, { captainId: CAPTAIN, name: "隊長新隊" });
        const statusBefore = await statusOf(tx, CAPTAIN);
        const result = await backfill(tx, CAPTAIN);
        const team = (await tx.query(`SELECT * FROM public.reading_teams WHERE id = $1`, [OTHER_TARGET_TEAM])).rows[0];
        const roster = await rosterOf(tx, OTHER_TARGET_TEAM);
        const statusAfter = await statusOf(tx, CAPTAIN);
        const again = await takeOver(tx, MATE);
        return { statusBefore, result, team, roster, statusAfter, again, plan: await enrolled(tx, THIRD) };
      });
      expect(outcome.statusBefore.teams).toEqual([expect.objectContaining({
        state: "backfill", role: "captain", ownTeamId: OTHER_TARGET_TEAM, ownTeamName: "隊長新隊", ownTeamVacancy: 2
      })]);
      expect(outcome.result).toMatchObject({ teamId: OTHER_TARGET_TEAM, addedCount: 2, skippedMembers: [] });
      expect(outcome.team).toMatchObject({ carried_from_team_id: TEAM, status: "ready" });
      expect(outcome.roster).toHaveLength(3);
      expect(outcome.plan).toBe(true);
      expect(outcome.statusAfter.teams).toEqual([]);
      expect(outcome.again.teams[0]).toMatchObject({ alreadyCarried: true, actorIsMember: true });
    });

    it("補到額滿為止，多的人略過並列出", async () => {
      const outcome = await asService(async tx => {
        await seed(tx);
        await addTargetTeam(tx, { captainId: CAPTAIN, name: "隊長新隊", memberIds: [OUTSIDER] });
        const statusBefore = await statusOf(tx, CAPTAIN);
        const result = await backfill(tx, CAPTAIN);
        return { statusBefore, result, roster: await rosterOf(tx, OTHER_TARGET_TEAM) };
      });
      expect(outcome.statusBefore.teams[0].roster.filter(row => row.reason === null)).toHaveLength(1);
      expect(outcome.statusBefore.teams[0].roster.filter(row => row.reason === "team_full")).toHaveLength(1);
      expect(outcome.result.addedCount).toBe(1);
      expect(outcome.result.skippedMembers).toEqual([expect.objectContaining({ reason: "team_full" })]);
      expect(outcome.roster).toHaveLength(3);
    });

    it("隊長在別人的隊當隊員不能補帶，但上月隊員仍可接手", async () => {
      await expect(asService(async tx => {
        await seed(tx);
        await addTargetTeam(tx, { captainId: OUTSIDER, name: "別隊", memberIds: [CAPTAIN] });
        return backfill(tx, CAPTAIN);
      })).rejects.toThrow(/team_backfill_captain_required/);
      const outcome = await asService(async tx => {
        await seed(tx);
        await addTargetTeam(tx, { captainId: OUTSIDER, name: "別隊", memberIds: [CAPTAIN] });
        const captain = await statusOf(tx, CAPTAIN);
        const mate = await statusOf(tx, MATE);
        await takeOver(tx, MATE);
        return { captain, mate, team: await carriedTeam(tx) };
      });
      expect(outcome.captain.teams).toEqual([]);
      expect(outcome.mate.teams[0]).toMatchObject({ state: "waiting", canTakeover: true });
      expect(outcome.team).toMatchObject({ captain_id: MATE });
    });

    it("隊伍額滿、或上月隊員都已經有隊：不顯示補帶", async () => {
      const full = await asService(async tx => {
        await seed(tx);
        await addTargetTeam(tx, { captainId: CAPTAIN, name: "隊長新隊", memberIds: [MATE, THIRD] });
        return statusOf(tx, CAPTAIN);
      });
      expect(full.teams).toEqual([]);
    });

    it("別人已帶入後，隊長不能再補帶同一支來源隊伍", async () => {
      await expect(asService(async tx => {
        await seed(tx);
        await addTargetTeam(tx, { captainId: CAPTAIN, name: "隊長新隊" });
        await takeOver(tx, MATE);
        return backfill(tx, CAPTAIN);
      })).rejects.toThrow(/team_backfill_already_carried/);
    });
  });

  it("新 RPC 只開給 service_role，authenticated 和 anon 都不能直接呼叫", async () => {
    const { rows } = await db.query(
      `SELECT p.proname,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
              has_function_privilege('service_role', p.oid, 'EXECUTE') AS service
       FROM pg_proc p
       WHERE p.proname IN ('get_reading_team_carry_status', 'take_over_reading_team_carry',
                           'backfill_reading_team_from_source', 'join_carried_reading_team')`
    );
    expect(rows).toHaveLength(4);
    rows.forEach(row => expect(row, row.proname).toMatchObject({ anon: false, authenticated: false, service: true }));
  });
});

// #675：測驗作答／計分／關卷／統計的特徵測試。先對改寫前的函式跑過，鎖住行為後才把逐題迴圈換成集合式寫法。
const examId = n => `e${String(n).padStart(7, "0")}-0000-4000-8000-000000000000`;
const EX = {
  paper: examId(1),
  plainPaper: examId(2),
  emptyPaper: examId(3),
  q: { tf: examId(11), single: examId(12), multi: examId(13), match: examId(14), order: examId(15), nokey: examId(16), missing: examId(17), short: examId(18) },
  plainQ: { a: examId(21), b: examId(22) },
  attempt: examId(31),
  practice: examId(32),
  rehearsal: examId(33),
  otherAttempt: examId(34)
};

async function seedExamPaper(tx, id, { status = "published", openAt = "now() - interval '1 hour'", closeAt = "now() + interval '1 hour'", linkedPlan = null, results = "NULL", practice = true } = {}) {
  await tx.query(
    `INSERT INTO public.exam_papers (id, title, status, open_at, close_at, duration_minutes, total_points, published_at, practice_retake_enabled, linked_plan_id, results_published_at)
     VALUES ($1, '測試試卷', $2, ${openAt}, ${closeAt}, 60, 100, now() - interval '2 hours', $3, $4, ${results})`,
    [id, status, practice, linkedPlan]
  );
}

async function seedExamQuestion(tx, id, paperId, section, position, points, answerKey) {
  await tx.query(
    `INSERT INTO public.exam_questions (id, paper_id, section, position, points, answer_key) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [id, paperId, section, position, points, answerKey === null ? null : JSON.stringify(answerKey)]
  );
}

async function seedExamAttempt(tx, id, paperId, userId, { status = "submitted", kind = "official", isTest = false, deadline = "now() + interval '30 minutes'", officialId = null, total = null } = {}) {
  await tx.query(
    `INSERT INTO public.exam_attempts (id, paper_id, user_id, status, attempt_kind, is_test, deadline_at, pledge_name, official_attempt_id, practice_acknowledged_at, started_at, submitted_at, auto_score, total_score)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::boolean, ${deadline}, '測試宣示', $7::uuid, CASE WHEN $5::text = 'practice' THEN now() END,
       TIMESTAMPTZ '2026-10-01 10:00:00+08', CASE WHEN $4::text <> 'in_progress' THEN TIMESTAMPTZ '2026-10-01 10:30:00+08' END, $8::numeric, $8::numeric)`,
    [id, paperId, userId, status, kind, isTest, officialId, total]
  );
}

const seedExamAnswer = (tx, attemptId, questionId, section, response, awarded = null) => tx.query(
  `INSERT INTO public.exam_answers (attempt_id, question_id, section, response, auto_correct, awarded_points) VALUES ($1, $2, $3, $4::jsonb, NULL, $5)`,
  [attemptId, questionId, section, response === undefined ? null : JSON.stringify(response), awarded]
);

/** 主試卷：涵蓋所有題型、沒填正解的題目、完全沒作答的題目、簡答。 */
async function seedExamFixture(tx) {
  await tx.query(
    `INSERT INTO public.app_feature_settings (key, enabled) VALUES ('speed_reading_exam', TRUE)
     ON CONFLICT (key) DO UPDATE SET enabled = TRUE`
  );
  await seedExamPaper(tx, EX.paper);
  await seedExamQuestion(tx, EX.q.tf, EX.paper, "truefalse", 1, 2, true);
  await seedExamQuestion(tx, EX.q.single, EX.paper, "single", 1, 3, 1);
  await seedExamQuestion(tx, EX.q.multi, EX.paper, "multiple", 1, 4, [0, 2]);
  await seedExamQuestion(tx, EX.q.match, EX.paper, "matching", 1, 5, { a: 1, b: 2 });
  await seedExamQuestion(tx, EX.q.order, EX.paper, "ordering", 1, 6, [2, 0, 1]);
  await seedExamQuestion(tx, EX.q.nokey, EX.paper, "single", 2, 7, null);
  await seedExamQuestion(tx, EX.q.missing, EX.paper, "single", 3, 8, 0);
  await seedExamQuestion(tx, EX.q.short, EX.paper, "shortanswer", 1, 10, null);
  // 沒有簡答的試卷
  await seedExamPaper(tx, EX.plainPaper);
  await seedExamQuestion(tx, EX.plainQ.a, EX.plainPaper, "truefalse", 1, 2, true);
  await seedExamQuestion(tx, EX.plainQ.b, EX.plainPaper, "single", 1, 3, 1);
  // 沒有題目的試卷
  await seedExamPaper(tx, EX.emptyPaper);
}

/** 主試卷上的一份作答：對 tf／multi／match，錯 single／order，nokey 沒正解，missing 沒作答；自動分 2+4+5=11。 */
async function seedExamAnswers(tx, attemptId, { shortAwarded = null } = {}) {
  await seedExamAnswer(tx, attemptId, EX.q.tf, "truefalse", true);
  await seedExamAnswer(tx, attemptId, EX.q.single, "single", 0);
  await seedExamAnswer(tx, attemptId, EX.q.multi, "multiple", [2, 0]);
  await seedExamAnswer(tx, attemptId, EX.q.match, "matching", { b: 2, a: 1 });
  await seedExamAnswer(tx, attemptId, EX.q.order, "ordering", [2, 1, 0]);
  await seedExamAnswer(tx, attemptId, EX.q.nokey, "single", 1);
  await seedExamAnswer(tx, attemptId, EX.q.short, "shortanswer", "我的簡答", shortAwarded);
}

/** 以超級使用者建好資料後切成 service_role（跟 nlc-data 一樣）執行，結束一律 rollback。 */
async function withExam(fn) {
  let result;
  let failure;
  try {
    await db.transaction(async tx => {
      await tx.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ role: "service_role" })]);
      await tx.exec(`SET LOCAL session_replication_role = replica`);
      await seedExamFixture(tx);
      await tx.exec(`SET LOCAL session_replication_role = DEFAULT`);
      // 測試中途要再放資料：暫時切回超級使用者、關掉觸發器
      const seed = async work => {
        await tx.exec(`RESET ROLE`);
        await tx.exec(`SET LOCAL session_replication_role = replica`);
        await work();
        await tx.exec(`SET LOCAL session_replication_role = DEFAULT`);
        await tx.exec(`SET LOCAL ROLE service_role`);
      };
      await tx.exec(`SET LOCAL ROLE service_role`);
      try {
        result = await fn(tx, seed);
      } catch (error) {
        failure = error;
      }
      await tx.rollback();
    });
  } catch (error) {
    if (!failure && !/rollback|aborted/i.test(String(error?.message))) throw error;
  }
  if (failure) throw failure;
  return result;
}

const attemptRow = async (tx, id) => (await tx.query(
  `SELECT status, submit_reason, auto_score::float8 AS auto, manual_score::float8 AS manual, total_score::float8 AS total
   FROM public.exam_attempts WHERE id = $1`, [id]
)).rows[0];

const answerRows = async (tx, id) => Object.fromEntries((await tx.query(
  `SELECT question_id, response, auto_correct, awarded_points::float8 AS points FROM public.exam_answers WHERE attempt_id = $1`, [id]
)).rows.map(row => [row.question_id, { response: row.response, correct: row.auto_correct, points: row.points }]));

describe("測驗計分 _exam_score_attempt（#675 特徵）", () => {
  const score = (tx, id) => tx.query(`SELECT public._exam_score_attempt($1)`, [id]);

  it("各題型計分；沒正解、沒作答都算 0 分；簡答沒批改前狀態留在 submitted、總分 NULL", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member);
        await seedExamAnswers(tx, EX.attempt);
      });
      await score(tx, EX.attempt);
      expect(await attemptRow(tx, EX.attempt)).toMatchObject({ status: "submitted", auto: 11, manual: null, total: null });
      const rows = await answerRows(tx, EX.attempt);
      expect(rows[EX.q.tf]).toMatchObject({ correct: true, points: 2 });
      expect(rows[EX.q.single]).toMatchObject({ correct: false, points: 0 });
      expect(rows[EX.q.multi]).toMatchObject({ correct: true, points: 4 });
      expect(rows[EX.q.match]).toMatchObject({ correct: true, points: 5 });
      expect(rows[EX.q.order]).toMatchObject({ correct: false, points: 0 });
      expect(rows[EX.q.nokey]).toMatchObject({ correct: false, points: 0 });
      // 沒作答的題目不會補列，簡答不被自動計分碰到
      expect(rows[EX.q.missing]).toBeUndefined();
      expect(rows[EX.q.short]).toMatchObject({ response: "我的簡答", correct: null, points: null });
    });
  });

  it("簡答都批改完 → graded，總分＝自動分＋簡答分", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member);
        await seedExamAnswers(tx, EX.attempt, { shortAwarded: 7 });
      });
      await score(tx, EX.attempt);
      expect(await attemptRow(tx, EX.attempt)).toMatchObject({ status: "graded", auto: 11, manual: 7, total: 18 });
      expect((await answerRows(tx, EX.attempt))[EX.q.short]).toMatchObject({ correct: null, points: 7 });
    });
  });

  it("試卷有簡答題但這份作答沒有簡答列 → 視同批改完，簡答分 0", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member);
        await seedExamAnswer(tx, EX.attempt, EX.q.tf, "truefalse", true);
      });
      await score(tx, EX.attempt);
      expect(await attemptRow(tx, EX.attempt)).toMatchObject({ status: "graded", auto: 2, manual: 0, total: 2 });
    });
  });

  it("沒有簡答的試卷 → graded、簡答分 0", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await seedExamAttempt(tx, EX.attempt, EX.plainPaper, ids.member);
        await seedExamAnswer(tx, EX.attempt, EX.plainQ.a, "truefalse", true);
        await seedExamAnswer(tx, EX.attempt, EX.plainQ.b, "single", 0);
      });
      await score(tx, EX.attempt);
      expect(await attemptRow(tx, EX.attempt)).toMatchObject({ status: "graded", auto: 2, manual: 0, total: 2 });
    });
  });

  it("沒有題目的試卷：自動分 0（不是 NULL）", async () => {
    await withExam(async (tx, seed) => {
      await seed(() => seedExamAttempt(tx, EX.attempt, EX.emptyPaper, ids.member));
      await score(tx, EX.attempt);
      expect(await attemptRow(tx, EX.attempt)).toMatchObject({ status: "graded", auto: 0, manual: 0, total: 0 });
    });
  });

  it("重作練習：簡答不等批改，直接 graded，manual NULL、總分＝自動分", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "graded" });
        await seedExamAttempt(tx, EX.practice, EX.paper, ids.member, { kind: "practice", officialId: EX.attempt });
        await seedExamAnswers(tx, EX.practice);
      });
      await score(tx, EX.practice);
      expect(await attemptRow(tx, EX.practice)).toMatchObject({ status: "graded", auto: 11, manual: null, total: 11 });
    });
  });

  it("作答中或不存在的作答：什麼都不做、不報錯", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "in_progress" });
        await seedExamAnswers(tx, EX.attempt);
      });
      await score(tx, EX.attempt);
      await score(tx, examId(999));
      expect(await attemptRow(tx, EX.attempt)).toMatchObject({ status: "in_progress", auto: null, total: null });
      expect((await answerRows(tx, EX.attempt))[EX.q.tf]).toMatchObject({ correct: null, points: null });
    });
  });

  it("改正解後重算會覆蓋舊分數；不屬於這份試卷的作答列不受影響", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member);
        await seedExamAnswers(tx, EX.attempt);
        // 掛在別份試卷題目上的髒資料
        await seedExamAnswer(tx, EX.attempt, EX.plainQ.a, "truefalse", true);
      });
      await score(tx, EX.attempt);
      await seed(() => tx.query(`UPDATE public.exam_questions SET answer_key = '0'::jsonb WHERE id = $1`, [EX.q.single]));
      await score(tx, EX.attempt);
      const rows = await answerRows(tx, EX.attempt);
      expect(rows[EX.q.single]).toMatchObject({ correct: true, points: 3 });
      expect(rows[EX.plainQ.a]).toMatchObject({ correct: null, points: null });
      expect((await attemptRow(tx, EX.attempt)).auto).toBe(14);
    });
  });
});

describe("測驗交卷 exam_submit_attempt（#675 特徵）", () => {
  const submit = async (tx, attemptId, answers, reason = "manual", actor = ids.member) => (await tx.query(
    `SELECT public.exam_submit_attempt($1, $2::jsonb, $3, $4) AS result`,
    [attemptId, answers === null ? null : JSON.stringify(answers), reason, actor]
  )).rows[0].result;

  it("送出的答案覆蓋暫存；沒送的保留暫存；JSON null 算有送；每題都補一列；多餘的 key 不理", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "in_progress" });
        await seedExamAnswer(tx, EX.attempt, EX.q.tf, "truefalse", false, 9);
        await seedExamAnswer(tx, EX.attempt, EX.q.single, "single", 2, 9);
        await seedExamAnswer(tx, EX.attempt, EX.q.multi, "multiple", [1], 9);
      });
      const result = await submit(tx, EX.attempt, {
        [EX.q.tf]: true, [EX.q.multi]: null, [EX.q.short]: "新的簡答", [EX.plainQ.a]: true
      });
      expect(result).toEqual({ attemptId: EX.attempt, status: "submitted", attemptKind: "official", autoScore: null, totalScore: null, alreadySubmitted: false });
      const rows = await answerRows(tx, EX.attempt);
      expect(Object.keys(rows)).toHaveLength(8);
      expect(rows[EX.q.tf]).toEqual({ response: true, correct: null, points: null });
      expect(rows[EX.q.single]).toEqual({ response: 2, correct: null, points: null });
      expect(rows[EX.q.multi]).toEqual({ response: null, correct: null, points: null });
      expect(rows[EX.q.short]).toEqual({ response: "新的簡答", correct: null, points: null });
      expect(rows[EX.q.order]).toEqual({ response: null, correct: null, points: null });
      expect(rows[EX.plainQ.a]).toBeUndefined();
      const { rows: [jsonNull] } = await tx.query(
        `SELECT response IS NULL AS sql_null, jsonb_typeof(response) AS kind FROM public.exam_answers WHERE attempt_id = $1 AND question_id = $2`,
        [EX.attempt, EX.q.multi]
      );
      expect(jsonNull).toEqual({ sql_null: false, kind: "null" });
      expect(await attemptRow(tx, EX.attempt)).toMatchObject({ status: "submitted", submit_reason: "manual", auto: null, manual: null, total: null });
    });
  });

  it("p_answers 是 NULL 或不是物件：只用暫存，不報錯", async () => {
    for (const payload of [null, [1, 2], 5]) {
      await withExam(async (tx, seed) => {
        await seed(async () => {
          await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "in_progress" });
          await seedExamAnswer(tx, EX.attempt, EX.q.tf, "truefalse", false);
        });
        await submit(tx, EX.attempt, payload);
        const rows = await answerRows(tx, EX.attempt);
        expect(rows[EX.q.tf].response).toBe(false);
        expect(Object.keys(rows)).toHaveLength(8);
      });
    }
  });

  it("送出原因只接受 manual／timeout／auto_close，其他一律 manual", async () => {
    await withExam(async (tx, seed) => {
      await seed(() => seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "in_progress" }));
      await submit(tx, EX.attempt, {}, "timeout");
      expect((await attemptRow(tx, EX.attempt)).submit_reason).toBe("timeout");
    });
    await withExam(async (tx, seed) => {
      await seed(() => seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "in_progress" }));
      await submit(tx, EX.attempt, {}, "亂填");
      expect((await attemptRow(tx, EX.attempt)).submit_reason).toBe("manual");
    });
  });

  it("重複送出不覆蓋答案；重作練習不能送出；別人的作答查不到", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "submitted" });
        await seedExamAnswer(tx, EX.attempt, EX.q.tf, "truefalse", false);
      });
      expect(await submit(tx, EX.attempt, { [EX.q.tf]: true })).toEqual({ attemptId: EX.attempt, status: "submitted", attemptKind: "official", alreadySubmitted: true });
      expect((await answerRows(tx, EX.attempt))[EX.q.tf].response).toBe(false);
    });
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "graded" });
        await seedExamAttempt(tx, EX.practice, EX.paper, ids.member, { status: "in_progress", kind: "practice", officialId: EX.attempt });
      });
      await expect(submit(tx, EX.practice, {})).rejects.toThrow(/exam_practice_no_submit/);
    });
    await withExam(async (tx, seed) => {
      await seed(() => seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "in_progress" }));
      await expect(submit(tx, EX.attempt, {}, "manual", ids.other)).rejects.toThrow(/exam_attempt_not_found/);
    });
  });

  it("試作送出就計分；正式作答要等收卷", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await tx.query(`UPDATE public.exam_papers SET status = 'draft' WHERE id = $1`, [EX.plainPaper]);
        await seedExamAttempt(tx, EX.rehearsal, EX.plainPaper, ids.admin, { status: "in_progress", isTest: true });
      });
      await submit(tx, EX.rehearsal, { [EX.plainQ.a]: true, [EX.plainQ.b]: 1 }, "manual", ids.admin);
      expect(await attemptRow(tx, EX.rehearsal)).toMatchObject({ status: "graded", auto: 5, manual: 0, total: 5 });
    });
  });

  it("已過截止時間才送：先被關卷收走，送出的答案不算", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await tx.query(`UPDATE public.exam_papers SET close_at = now() - interval '1 minute' WHERE id = $1`, [EX.plainPaper]);
        await seedExamAttempt(tx, EX.attempt, EX.plainPaper, ids.member, { status: "in_progress" });
        await seedExamAnswer(tx, EX.attempt, EX.plainQ.a, "truefalse", true);
      });
      const result = await submit(tx, EX.attempt, { [EX.plainQ.b]: 1 });
      expect(result).toMatchObject({ status: "graded", alreadySubmitted: true });
      const rows = await answerRows(tx, EX.attempt);
      expect(rows[EX.plainQ.a]).toEqual({ response: true, correct: true, points: 2 });
      expect(rows[EX.plainQ.b]).toEqual({ response: null, correct: false, points: 0 });
      expect(await attemptRow(tx, EX.attempt)).toMatchObject({ status: "graded", submit_reason: "auto_close", auto: 2, total: 2 });
    });
  });
});

describe("測驗暫存 exam_save_progress（#675 特徵）", () => {
  const save = async (tx, attemptId, answers, actor = ids.member) => (await tx.query(
    `SELECT public.exam_save_progress($1, $2::jsonb, $3) AS result`,
    [attemptId, answers === null ? null : JSON.stringify(answers), actor]
  )).rows[0].result;

  it("只寫有送的題目；已存的被覆蓋並清掉計分；不屬於本卷的題目不理；JSON null 照存", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "in_progress" });
        await seedExamAnswer(tx, EX.attempt, EX.q.tf, "truefalse", false, 9);
        await seedExamAnswer(tx, EX.attempt, EX.q.single, "single", 2, 9);
      });
      const result = await save(tx, EX.attempt, { [EX.q.tf]: true, [EX.q.multi]: null, [EX.q.short]: "暫存", [EX.plainQ.a]: true, [examId(999)]: 1 });
      expect(result).toMatchObject({ attemptId: EX.attempt, saved: true, attemptKind: "official", practiceCloseAt: null });
      expect(result.secondsRemaining).toBeGreaterThan(0);
      const rows = await answerRows(tx, EX.attempt);
      expect(Object.keys(rows).sort()).toEqual([EX.q.tf, EX.q.single, EX.q.multi, EX.q.short].sort());
      expect(rows[EX.q.tf]).toEqual({ response: true, correct: null, points: null });
      expect(rows[EX.q.single]).toEqual({ response: 2, correct: null, points: 9 });
      expect(rows[EX.q.multi].response).toBeNull();
      const { rows: [row] } = await tx.query(
        `SELECT section, jsonb_typeof(response) AS kind FROM public.exam_answers WHERE attempt_id = $1 AND question_id = $2`,
        [EX.attempt, EX.q.multi]
      );
      expect(row).toEqual({ section: "multiple", kind: "null" });
    });
  });

  it("大寫 UUID 當 key 也對得到題目；同一題大小寫都送時，以小寫那筆為準（jsonb 排序較後）", async () => {
    const upper = id => id.replace(/e/g, "E");
    await withExam(async (tx, seed) => {
      await seed(() => seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "in_progress" }));
      await save(tx, EX.attempt, { [upper(EX.q.tf)]: "大寫", [upper(EX.q.single)]: "大寫", [EX.q.single]: "小寫" });
      const rows = await answerRows(tx, EX.attempt);
      expect(rows[EX.q.tf].response).toBe("大寫");
      expect(rows[EX.q.single].response).toBe("小寫");
    });
  });

  it("key 不是 UUID 就整筆失敗，即使試卷沒有題目；不是物件也失敗；NULL 視同空物件", async () => {
    await withExam(async (tx, seed) => {
      await seed(() => seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "in_progress" }));
      await expect(save(tx, EX.attempt, { "not-a-uuid": 1 })).rejects.toThrow(/invalid input syntax for type uuid/);
    });
    await withExam(async (tx, seed) => {
      await seed(() => seedExamAttempt(tx, EX.attempt, EX.emptyPaper, ids.member, { status: "in_progress" }));
      await expect(save(tx, EX.attempt, { "not-a-uuid": 1 })).rejects.toThrow(/invalid input syntax for type uuid/);
    });
    await withExam(async (tx, seed) => {
      await seed(() => seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "in_progress" }));
      await expect(save(tx, EX.attempt, [1, 2])).rejects.toThrow(/non-object/);
    });
    await withExam(async (tx, seed) => {
      await seed(() => seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "in_progress" }));
      expect(await save(tx, EX.attempt, null)).toMatchObject({ saved: true });
      expect(await answerRows(tx, EX.attempt)).toEqual({});
    });
  });

  it("鎖定情況：已交卷、超過期限 120 秒、別人的作答、複習期限已過", async () => {
    await withExam(async (tx, seed) => {
      await seed(() => seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "submitted" }));
      await expect(save(tx, EX.attempt, {})).rejects.toThrow(/exam_attempt_locked/);
    });
    await withExam(async (tx, seed) => {
      await seed(() => seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "in_progress", deadline: "now() - interval '121 seconds'" }));
      await expect(save(tx, EX.attempt, {})).rejects.toThrow(/exam_time_up/);
    });
    await withExam(async (tx, seed) => {
      await seed(() => seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "in_progress", deadline: "now() - interval '119 seconds'" }));
      expect(await save(tx, EX.attempt, {})).toMatchObject({ saved: true, secondsRemaining: 0 });
    });
    await withExam(async (tx, seed) => {
      await seed(() => seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "in_progress" }));
      await expect(save(tx, EX.attempt, {}, ids.other)).rejects.toThrow(/exam_attempt_not_found/);
    });
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await tx.query(`UPDATE public.exam_papers SET status = 'closed', close_at = now() - interval '1 hour' WHERE id = $1`, [EX.paper]);
        await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "graded" });
        await seedExamAttempt(tx, EX.practice, EX.paper, ids.member, { status: "in_progress", kind: "practice", officialId: EX.attempt });
      });
      const result = await save(tx, EX.practice, { [EX.q.tf]: true });
      expect(result).toMatchObject({ saved: true, attemptKind: "practice", secondsRemaining: null });
      expect(result.practiceCloseAt).toBeTruthy();
      expect((await answerRows(tx, EX.practice))[EX.q.tf].response).toBe(true);
    });
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await tx.query(`UPDATE public.exam_papers SET status = 'closed', close_at = now() - interval '2 days' WHERE id = $1`, [EX.paper]);
        await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "graded" });
        await seedExamAttempt(tx, EX.practice, EX.paper, ids.member, { status: "in_progress", kind: "practice", officialId: EX.attempt });
      });
      // 過期的複習先被 sweep 收走 → 鎖定
      await expect(save(tx, EX.practice, {})).rejects.toThrow(/exam_attempt_locked/);
    });
  });
});

describe("測驗關卷（#675 特徵）", () => {
  const sweep = async tx => (await tx.query(`SELECT public._exam_close_expired_papers() AS n`)).rows[0].n;
  const paperRow = async (tx, id) => (await tx.query(`SELECT status, close_reason, closed_at IS NOT NULL AS has_closed_at FROM public.exam_papers WHERE id = $1`, [id])).rows[0];

  it("過截止時間：卷變 closed、正式作答補滿答案並計分、重作練習不動、試作刪除", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await tx.query(`UPDATE public.exam_papers SET close_at = now() - interval '1 second' WHERE id = $1`, [EX.paper]);
        await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "in_progress" });
        await seedExamAnswer(tx, EX.attempt, EX.q.tf, "truefalse", true);
        await seedExamAttempt(tx, EX.otherAttempt, EX.paper, ids.other, { status: "submitted" });
        await seedExamAnswer(tx, EX.otherAttempt, EX.q.tf, "truefalse", true);
        await seedExamAnswer(tx, EX.otherAttempt, EX.q.short, "shortanswer", "簡答", 4);
        await seedExamAttempt(tx, EX.practice, EX.paper, ids.other, { status: "in_progress", kind: "practice", officialId: EX.otherAttempt });
        await seedExamAttempt(tx, EX.rehearsal, EX.paper, ids.admin, { status: "in_progress", isTest: true });
      });
      expect(await sweep(tx)).toBe(1);
      expect(await paperRow(tx, EX.paper)).toEqual({ status: "closed", close_reason: "scheduled", has_closed_at: true });
      // 作答中被收卷：補滿 8 題，簡答沒批改所以停在 submitted
      expect(Object.keys(await answerRows(tx, EX.attempt))).toHaveLength(8);
      expect(await attemptRow(tx, EX.attempt)).toMatchObject({ status: "submitted", submit_reason: "auto_close", auto: 2, manual: null, total: null });
      // 收卷前已交：簡答批改過，自動 graded；沒有被補列
      expect(Object.keys(await answerRows(tx, EX.otherAttempt))).toHaveLength(2);
      expect(await attemptRow(tx, EX.otherAttempt)).toMatchObject({ status: "graded", auto: 2, manual: 4, total: 6 });
      expect((await attemptRow(tx, EX.practice)).status).toBe("in_progress");
      expect(await attemptRow(tx, EX.rehearsal)).toBeUndefined();
      // 再跑一次沒有事情做
      expect(await sweep(tx)).toBe(0);
    });
  });

  it("重作練習過了截止後一天自動交卷", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await tx.query(`UPDATE public.exam_papers SET status = 'closed', close_at = now() - interval '1 day' WHERE id = $1`, [EX.paper]);
        await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "graded" });
        await seedExamAttempt(tx, EX.practice, EX.paper, ids.member, { status: "in_progress", kind: "practice", officialId: EX.attempt });
      });
      await sweep(tx);
      expect(await attemptRow(tx, EX.practice)).toMatchObject({ status: "submitted", submit_reason: "auto_close" });
    });
  });

  it("還沒到截止時間：卷不動；開放前的試作留著，開放後才刪", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await tx.query(`UPDATE public.exam_papers SET open_at = now() + interval '1 hour', close_at = now() + interval '2 hours' WHERE id = $1`, [EX.plainPaper]);
        await seedExamAttempt(tx, EX.rehearsal, EX.plainPaper, ids.admin, { status: "in_progress", isTest: true });
        await seedExamAttempt(tx, EX.otherAttempt, EX.paper, ids.admin, { status: "in_progress", isTest: true });
      });
      expect(await sweep(tx)).toBe(0);
      expect((await paperRow(tx, EX.plainPaper)).status).toBe("published");
      expect((await attemptRow(tx, EX.rehearsal)).status).toBe("in_progress");
      expect(await attemptRow(tx, EX.otherAttempt)).toBeUndefined();
    });
  });

  it("exam_recompute_scores 重算正式與重作練習；改正解後分數跟著變", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await tx.query(`UPDATE public.exam_papers SET status = 'closed', close_at = now() - interval '1 hour' WHERE id = $1`, [EX.plainPaper]);
        await seedExamAttempt(tx, EX.attempt, EX.plainPaper, ids.member, { status: "graded" });
        await seedExamAnswer(tx, EX.attempt, EX.plainQ.a, "truefalse", true);
        await seedExamAnswer(tx, EX.attempt, EX.plainQ.b, "single", 0);
        await seedExamAttempt(tx, EX.practice, EX.plainPaper, ids.member, { status: "submitted", kind: "practice", officialId: EX.attempt });
        await seedExamAnswer(tx, EX.practice, EX.plainQ.b, "single", 0);
        await tx.query(`UPDATE public.exam_questions SET answer_key = '0'::jsonb WHERE id = $1`, [EX.plainQ.b]);
      });
      const { rows: [{ result }] } = await tx.query(`SELECT public.exam_recompute_scores($1, $2) AS result`, [EX.plainPaper, ids.admin]);
      expect(result).toEqual({ paperId: EX.plainPaper, recomputed: 1, practiceRecomputed: 1 });
      expect(await attemptRow(tx, EX.attempt)).toMatchObject({ status: "graded", auto: 5, total: 5 });
      expect(await attemptRow(tx, EX.practice)).toMatchObject({ status: "graded", auto: 3, total: 3 });
    });
  });
});

describe("首頁測驗卡片（#675：不再執行關卷寫入，到時間仍立刻看到已截止）", () => {
  const homeExams = async (tx, actor = ids.member) =>
    (await tx.query(`SELECT public.exam_home_exams($1) AS result`, [actor])).rows[0].result;
  const homeBanner = async (tx, actor = ids.member) =>
    (await tx.query(`SELECT public.exam_home_banner($1) AS result`, [actor])).rows[0].result;
  const paperStatus = async (tx, id) =>
    (await tx.query(`SELECT status FROM public.exam_papers WHERE id = $1`, [id])).rows[0].status;
  const onlyPaper = (tx, id) => tx.query(`DELETE FROM public.exam_papers WHERE id <> $1`, [id]);
  const withoutClock = ({ serverNow: _serverNow, ...card }) => card;

  it("作答期間：可進入、作答中都照實回報", async () => {
    await withExam(async (tx, seed) => {
      await seed(() => onlyPaper(tx, EX.paper));
      expect((await homeExams(tx))[0]).toMatchObject({
        paperId: EX.paper, status: "published", stage: "open", inWindow: true, canEnter: true,
        myAttemptStatus: null, canReviewOfficial: false, canPractice: false, resultReady: false
      });
      await seed(() => seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "in_progress" }));
      expect((await homeBanner(tx))).toMatchObject({
        paperId: EX.paper, status: "published", stage: "open", canEnter: false,
        myAttemptStatus: "in_progress", canReviewOfficial: false, canPractice: false
      });
    });
  });

  it("管理員試作過，開放後首頁仍能進入正式作答——首頁是管理員唯一的作答入口（#797）", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await onlyPaper(tx, EX.paper);
        await seedExamAttempt(tx, EX.rehearsal, EX.paper, ids.admin, { status: "graded", isTest: true });
      });
      expect((await homeExams(tx, ids.admin))[0]).toMatchObject({
        paperId: EX.paper, stage: "open", canEnter: true, myAttemptStatus: null, officialAttemptId: null
      });
    });
  });

  it("已排程未開放：顯示 scheduled，不能進入", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await onlyPaper(tx, EX.paper);
        await tx.query(`UPDATE public.exam_papers SET open_at = now() + interval '1 hour', close_at = now() + interval '2 hours' WHERE id = $1`, [EX.paper]);
      });
      expect((await homeExams(tx))[0]).toMatchObject({ status: "published", stage: "scheduled", inWindow: false, canEnter: false });
    });
  });

  it("過了截止時間、排程還沒跑：卡片跟關卷後一模一樣", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await onlyPaper(tx, EX.paper);
        await tx.query(`UPDATE public.exam_papers SET close_at = now() - interval '1 second' WHERE id = $1`, [EX.paper]);
        await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "in_progress" });
      });
      const before = await homeExams(tx);
      expect(before).toHaveLength(1);
      expect(before[0]).toMatchObject({
        status: "closed", stage: "grading", inWindow: false, canEnter: false,
        myAttemptStatus: "submitted", canReviewOfficial: true, canPractice: true, resultReady: false, myTotalScore: null
      });
      const banner = await homeBanner(tx);
      await tx.query(`SELECT public._exam_close_expired_papers()`);
      expect(await paperStatus(tx, EX.paper)).toBe("closed");
      const after = await homeExams(tx);
      expect(after.map(withoutClock)).toEqual(before.map(withoutClock));
      expect(withoutClock(await homeBanner(tx))).toEqual(withoutClock(banner));
    });
  });

  it("過了截止時間又沒作答：首頁不顯示這份卷", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await onlyPaper(tx, EX.paper);
        await tx.query(`UPDATE public.exam_papers SET close_at = now() - interval '1 second' WHERE id = $1`, [EX.paper]);
      });
      expect(await homeExams(tx)).toEqual([]);
      expect(await homeBanner(tx)).toBeNull();
    });
  });

  it("首頁兩支 RPC 不寫入：卷、作答、試作都原封不動", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await onlyPaper(tx, EX.paper);
        await tx.query(`UPDATE public.exam_papers SET close_at = now() - interval '1 second' WHERE id = $1`, [EX.paper]);
        await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "in_progress" });
        await seedExamAttempt(tx, EX.rehearsal, EX.paper, ids.admin, { status: "in_progress", isTest: true });
      });
      await homeExams(tx);
      await homeBanner(tx);
      expect(await paperStatus(tx, EX.paper)).toBe("published");
      expect((await attemptRow(tx, EX.attempt)).status).toBe("in_progress");
      expect((await attemptRow(tx, EX.rehearsal)).status).toBe("in_progress");
      expect(await answerRows(tx, EX.attempt)).toEqual({});
    });
  });

  it("重作練習到期還沒被收：卡片不再顯示作答中", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await onlyPaper(tx, EX.paper);
        await tx.query(`UPDATE public.exam_papers SET status = 'closed', close_at = now() - interval '1 day' WHERE id = $1`, [EX.paper]);
        await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "graded" });
        await seedExamAttempt(tx, EX.practice, EX.paper, ids.member, { status: "in_progress", kind: "practice", officialId: EX.attempt });
      });
      const { rows: [{ result }] } = await tx.query(`SELECT public._exam_member_paper_summary($1, $2, FALSE) AS result`, [EX.paper, ids.member]);
      expect(result).toMatchObject({ practiceAttemptStatus: "submitted", canPractice: false, practiceReviewReady: true });
    });
  });

  it("功能關閉時回空", async () => {
    await withExam(async (tx, seed) => {
      await seed(() => tx.query(`UPDATE public.app_feature_settings SET enabled = FALSE WHERE key = 'speed_reading_exam'`));
      expect(await homeExams(tx)).toEqual([]);
      expect(await homeBanner(tx)).toBeNull();
    });
  });

  it("其他觸發點都還在：排程，以及進入作答／查成績／我的測驗／後台試卷／統計／交卷", async () => {
    const { rows } = await db.query(`SELECT schedule, command FROM cron.job WHERE jobname = 'exam-auto-close'`);
    expect(rows).toEqual([{ schedule: "* * * * *", command: "SELECT public._exam_close_expired_papers();" }]);
    const triggers = [
      tx => tx.query(`SELECT public.exam_get_for_attempt($1, $2)`, [EX.paper, ids.member]),
      tx => tx.query(`SELECT public.exam_get_my_result($1, $2)`, [EX.paper, ids.member]),
      tx => tx.query(`SELECT public.exam_my_papers($1)`, [ids.member]),
      tx => tx.query(`SELECT public.exam_get_paper_admin($1, $2)`, [EX.paper, ids.admin]),
      tx => tx.query(`SELECT public.exam_get_stats($1, $2)`, [EX.paper, ids.admin]),
      tx => tx.query(`SELECT public.exam_finalize_expired($1, $2)`, [EX.paper, ids.admin])
    ];
    for (const trigger of triggers) {
      await withExam(async (tx, seed) => {
        await seed(() => tx.query(`UPDATE public.exam_papers SET close_at = now() - interval '1 second' WHERE id = $1`, [EX.paper]));
        await trigger(tx);
        expect(await paperStatus(tx, EX.paper)).toBe("closed");
      });
    }
  });
});

// #811：先指派、再按「未作答全部給 0 分」的卷沒有東西要批，不列進批改名單；還沒計分的空白卷要留著，不然沒人處理。
describe("批改名單略過簡答全部未作答、已完成計分的卷（#811）", () => {
  const call = async (tx, sql, params) => (await tx.query(`SELECT ${sql} AS r`, params)).rows[0].r;
  const short2 = examId(19);
  const person = n => `20000000-0000-4000-8000-0000000081${String(n).padStart(2, "0")}`;
  const attemptId = n => examId(8100 + n);
  const grader = person(90);
  const otherGrader = person(91);
  const pastor = person(92);
  // [兩題簡答的作答, 計分後的狀態, 該不該列在名單]；undefined＝SQL NULL
  const CASES = [
    { name: "有作答、還沒批", answers: ["我的簡答", "第二題"], graded: false, listed: true },
    { name: "全空（NULL、JSON null）、已給 0 分", answers: [undefined, null], graded: true, listed: false },
    { name: "全空（空字串、各種空白字元）、已給 0 分", answers: ["", " \n\t\r\u3000\u00a0\u1680\u2007\u202f\ufeff"], graded: true, listed: false },
    { name: "全空、還沒計分", answers: [undefined, ""], graded: false, listed: true },
    { name: "只答一題、已批完", answers: ["", "只寫這題"], graded: true, listed: true },
    { name: "有作答但得 0 分、已批完", answers: ["寫錯了", "也寫錯"], graded: true, listed: true },
    { name: "只有 JS trim 不會去掉的 U+0085、已批完", answers: ["\u0085", ""], graded: true, listed: true },
    { name: "內容前後有空白、已批完", answers: ["\n　恩典　\n", null], graded: true, listed: true }
  ];

  const withGrading = fn => withExam(async (tx, seed) => {
    await seed(async () => {
      await seedExamQuestion(tx, short2, EX.paper, "shortanswer", 2, 10, null);
      const add = (id, name, role = null) => tx.query(
        `INSERT INTO public.profiles (id, name, role_id, is_active)
         SELECT $1, $2, COALESCE((SELECT id FROM public.role_definitions WHERE code = $4), role_id), TRUE FROM public.profiles WHERE id = $3`,
        [id, name, ids.member, role]);
      await add(grader, "批改甲");
      await add(otherGrader, "批改乙");
      await add(pastor, "牧者", "pastor");
      for (const [i, item] of CASES.entries()) {
        await add(person(i), item.name);
        await seedExamAttempt(tx, attemptId(i), EX.paper, person(i), { status: item.graded ? "graded" : "submitted", total: item.graded ? 0 : null });
        await seedExamAnswer(tx, attemptId(i), EX.q.short, "shortanswer", item.answers[0], item.graded ? 0 : null);
        await seedExamAnswer(tx, attemptId(i), short2, "shortanswer", item.answers[1], item.graded ? 0 : null);
        await tx.query(`INSERT INTO public.exam_grading_assignments (attempt_id, paper_id, grader_id, assigned_by, seq) VALUES ($1, $2, $3, $4, $5)`,
          [attemptId(i), EX.paper, grader, ids.admin, i + 1]);
      }
      // 別人名下一份全空、已計分的卷：不能算進批改甲略過的份數
      await add(person(50), "別人名下的卷");
      await seedExamAttempt(tx, attemptId(50), EX.paper, person(50), { status: "graded", total: 0 });
      await seedExamAnswer(tx, attemptId(50), EX.q.short, "shortanswer", undefined, 0);
      await tx.query(`INSERT INTO public.exam_grading_assignments (attempt_id, paper_id, grader_id, assigned_by, seq) VALUES ($1, $2, $3, $4, 51)`,
        [attemptId(50), EX.paper, otherGrader, ids.admin]);
    });
    await fn(tx);
  });
  const workspace = (tx, actor) => call(tx, `public.exam_get_grading_workspace($1, $2)`, [EX.paper, actor]);
  const listedRows = CASES.map((item, i) => ({ name: item.name, seq: i + 1, listed: item.listed })).filter(item => item.listed)
    .map(({ name, seq }) => ({ name, seq }));

  it("批改人員、管理員、牧者看到的名單都只剩要看的卷，固定序號不變", async () => {
    await withGrading(async tx => {
      for (const [actor, hidden] of [[grader, 2], [ids.admin, 3], [pastor, 3]]) {
        const data = await workspace(tx, actor);
        expect(data.roster.map(({ name, seq }) => ({ name, seq }))).toEqual(listedRows);
        expect(data.hiddenBlankCount).toBe(hidden);
      }
    });
  });

  it("名下全部都不用批：回空名單和份數，不會被當成沒被指派；真的沒被指派仍然擋", async () => {
    await withGrading(async tx => {
      const data = await workspace(tx, otherGrader);
      expect(data.roster).toEqual([]);
      expect(data.hiddenBlankCount).toBe(1);
    });
    await withGrading(async tx => {
      await expect(workspace(tx, person(0))).rejects.toThrow("exam_grading_not_assigned");
    });
  });

  it("重設批改後（退回未計分）會回到名單，序號還是同一號", async () => {
    await withGrading(async tx => {
      await call(tx, `public.exam_reset_attempt_grading($1, $2)`, [attemptId(1), ids.admin]);
      expect((await workspace(tx, grader)).roster).toContainEqual(expect.objectContaining({ attemptId: attemptId(1), seq: 2 }));
    });
  });

  it("後台簡答指派清單：一份都不少，用 blankGraded 標出不用指派的", async () => {
    await withGrading(async tx => {
      const rows = await call(tx, `public.exam_list_gradable_attempts($1, '{}'::jsonb, $2)`, [EX.paper, ids.admin]);
      expect(rows).toHaveLength(CASES.length + 1);
      for (const [i, item] of CASES.entries()) {
        expect(rows.find(r => r.attemptId === attemptId(i)), item.name).toMatchObject({ blankGraded: !item.listed, gradingSeq: i + 1 });
      }
    });
  });
});

// #789：大測驗當天換方式登入，會開出一個會員中心還不認得的新帳號（沒有牧區、沒有計畫）。要能考完，考後再合併。
describe("沒有會員資料的新帳號考大測驗（#789）", () => {
  const newcomer = "20000000-0000-4000-8000-000000000789";
  const call = async (tx, sql, params) => (await tx.query(`SELECT ${sql} AS r`, params)).rows[0].r;

  it("首頁看得到、能開始作答、考到第 95 分鐘照樣能存檔和交卷；合併後成績跟著回原本的帳號", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await tx.query(`INSERT INTO public.profiles (id, name, role_id, is_active, member_context_sync_error)
          SELECT $1, '', role_id, TRUE, 'member_hub_context_not_found' FROM public.profiles WHERE id = $2`, [newcomer, ids.member]);
        await tx.query(`UPDATE public.exam_papers SET duration_minutes = 120, close_at = now() + interval '4 hours' WHERE id = $1`, [EX.paper]);
      });

      const cards = await call(tx, `public.exam_home_exams($1)`, [newcomer]);
      expect(cards.find(card => card.paperId === EX.paper)).toMatchObject({ canEnter: true, myAttemptStatus: null });

      const started = await call(tx, `public.exam_start_attempt($1, '新會友', NULL, $2)`, [EX.paper, newcomer]);
      expect(started).toMatchObject({ status: "in_progress", resumed: false });
      expect(started.secondsRemaining).toBeGreaterThan(119 * 60);

      // 時間快轉 95 分鐘
      await seed(() => tx.query(`UPDATE public.exam_attempts SET started_at = started_at - interval '95 minutes',
        deadline_at = deadline_at - interval '95 minutes' WHERE id = $1`, [started.attemptId]));
      const saved = await call(tx, `public.exam_save_progress($1, $2::jsonb, $3)`,
        [started.attemptId, JSON.stringify({ [EX.q.tf]: true }), newcomer]);
      expect(saved.saved).toBe(true);
      expect(saved.secondsRemaining).toBeGreaterThan(24 * 60);

      await call(tx, `public.exam_submit_attempt($1, $2::jsonb, 'manual', $3)`,
        [started.attemptId, JSON.stringify({ [EX.q.tf]: true, [EX.q.single]: 1, [EX.q.short]: "我的簡答" }), newcomer]);
      const submitted = await attemptRow(tx, started.attemptId);
      expect(submitted).toMatchObject({ status: "submitted", submit_reason: "manual" });

      await call(tx, `public.admin_merge_profiles($1, $2, FALSE)`, [newcomer, ids.member]);
      const { rows } = await tx.query(`SELECT user_id FROM public.exam_attempts WHERE id = $1`, [started.attemptId]);
      expect(rows).toEqual([{ user_id: ids.member }]);
      expect(await attemptRow(tx, started.attemptId)).toEqual(submitted);
      expect((await answerRows(tx, started.attemptId))[EX.q.short].response).toBe("我的簡答");

      // 正式作答收卷才計分：合併在收卷前做，一樣算得到分數
      await seed(() => tx.query(`UPDATE public.exam_papers SET close_at = now() - interval '1 second' WHERE id = $1`, [EX.paper]));
      await call(tx, `public.exam_my_papers($1)`, [ids.member]);
      expect((await attemptRow(tx, started.attemptId)).auto).toBe(5);
    });
  });
});

describe("測驗統計 exam_get_stats（#675 特徵）", () => {
  const statId = n => `f${String(n).padStart(7, "0")}-0000-4000-8000-000000000000`;
  const S = {
    paper: statId(1),
    q: statId(2),
    teamOld: statId(3), team3: statId(4), team6: statId(5),
    leader: statId(9),
    user: n => statId(100 + n),
    attempt: n => statId(200 + n),
    plan: n => statId(300 + n)
  };
  // 1,2,6,10-14 讀完一遍；3 沒讀完；4 只有個人計畫；5 沒計畫；7 交卷未批改；8 作答中；9 試作不算
  const USERS = [
    [1, "大區甲", "牧區一", "小組一", "graded", 90], [2, "大區甲", "牧區一", "小組一", "graded", 80],
    [3, "大區甲", "牧區一", "小組二", "graded", 70], [4, "大區乙", "牧區二", "小組三", "graded", 60],
    [5, "大區乙", "牧區二", "小組三", "graded", 50], [6, "大區乙", "牧區二", "小組四", "graded", 40],
    [7, "大區甲", "牧區一", "小組一", "submitted", null], [8, "大區乙", "牧區二", "小組三", "in_progress", null],
    [9, "大區甲", "牧區一", "小組一", "graded", 100], [10, "大區甲", "牧區一", "小組一", "graded", 30],
    [11, "大區甲", "", "", "graded", 20],
    // 讓牧區一、小組一在開篩選時母體也滿 5 人，prZone／prGroup 才算得出來
    [12, "大區甲", "牧區一", "小組一", "graded", 85], [13, "大區甲", "牧區一", "小組一", "graded", 75],
    [14, "大區甲", "牧區一", "小組一", "graded", 65]
  ];

  async function seedStats(tx) {
    const role = async code => (await tx.query(`SELECT id FROM public.role_definitions WHERE code = $1`, [code])).rows[0].id;
    const memberRole = await role("member");
    await seedExamPaper(tx, S.paper, { linkedPlan: ids.plan, closeAt: "now() - interval '1 hour'", openAt: "now() - interval '2 hours'", status: "closed" });
    await seedExamQuestion(tx, S.q, S.paper, "single", 1, 10, 1);
    for (const [n, region, zone, group, status, total] of USERS) {
      await tx.query(
        `INSERT INTO public.profiles (id, name, role_id, great_region, pastoral_zone, small_group, is_active) VALUES ($1, $2, $3, $4, $5, $6, TRUE)`,
        [S.user(n), `統計會友 ${String(n).padStart(2, "0")}`, memberRole, region, zone, group]
      );
      await seedExamAttempt(tx, S.attempt(n), S.paper, S.user(n), { status, total, isTest: n === 9 });
      if (status !== "in_progress") await seedExamAnswer(tx, S.attempt(n), S.q, "single", n % 2);
    }
    await tx.query(
      `INSERT INTO public.profiles (id, name, role_id, great_region, pastoral_zone, small_group, managed_zones, is_active) VALUES ($1, '統計牧區長', $2, '大區甲', '牧區一', '小組一', '牧區一', TRUE)`,
      [S.leader, await role("zone_leader")]
    );
    const plan = (n, round, personal = false, globalPlan = ids.plan) => tx.query(
      `INSERT INTO public.reading_plans (id, user_id, global_plan_id, name, start_date, end_date, target_books, current_round, is_personal)
       VALUES ($1, $2, $3, '統計計畫', '2026-09-01', '2026-12-31', ARRAY['GEN'], $4, $5)`,
      [S.plan(n), S.user(n), globalPlan, round, personal]
    );
    await plan(1, 2);
    await plan(2, 1);
    await plan(3, 1);
    await plan(4, 2, true, null);
    await plan(6, 3);
    await plan(10, 2);
    await plan(11, 2);
    await plan(12, 2);
    await plan(13, 2);
    await plan(14, 2);
    const logs = (n, chapters) => Promise.all(chapters.map(chapter => tx.query(
      `INSERT INTO public.reading_logs (user_id, plan_id, book, chapter, round) VALUES ($1, $2, 'GEN', $3, 1)`,
      [S.user(n), S.plan(n), chapter]
    )));
    await logs(2, [1, 2, 3]);
    await logs(3, [1, 2]);
    await logs(4, [1, 2, 3]); // 個人計畫的紀錄不算
    await tx.query(
      `INSERT INTO public.reading_teams (id, global_plan_id, division, name, captain_id, invite_code, carried_from_team_id, created_at) VALUES
         ($1, $4, 3, '舊三人隊', $5, 'STATOLD001', NULL, now() - interval '30 days'),
         ($2, $4, 3, '三人隊', $5, 'STATNEW001', $1, now() - interval '1 day'),
         ($3, $4, 6, '六人隊', $6, 'STATSIX001', NULL, now() - interval '1 day')`,
      [S.teamOld, S.team3, S.team6, ids.plan, S.user(1), S.user(4)]
    );
    const members = (team, division, users) => Promise.all(users.map(n => tx.query(
      `INSERT INTO public.reading_team_members (team_id, global_plan_id, division, user_id, member_role) VALUES ($1, $2, $3, $4, 'member')`,
      [team, ids.plan, division, S.user(n)]
    )));
    await members(S.team3, 3, [1, 2, 3]);
    await members(S.team6, 6, [4, 5, 6]);
  }

  const stats = async (tx, actor, firstRound = false, book = null, chapters = null) => (await tx.query(
    `SELECT public.exam_get_stats($1, $2, $3, $4, $5) AS result`, [S.paper, actor, firstRound, book, chapters]
  )).rows[0].result;

  /** 去掉隨每次執行變動的 id、把名單壓成一行，讓快照讀得懂。 */
  const view = r => ({
    meta: [r.scope, r.prVisible, r.resultsPublished, r.readingBook, r.requireFirstRound].join("|"),
    overall: r.overall,
    byRegion: r.byRegion,
    byZone: r.byZone,
    byGroup: r.byGroup,
    byTeamSize: r.byTeamSize,
    teamRanking: r.teamRanking.map(({ teamId: _teamId, ...team }) => team),
    byQuestion: r.byQuestion,
    roster: r.roster.map(row => [row.name.slice(-2), row.status, row.totalScore, row.timeSeconds, row.teamLabel, row.firstRoundDone, row.prChurch, row.prZone, row.prGroup].join("|"))
  });

  // 快照是改寫前的函式產生的（#675），之後不該因為效能改寫而變動
  const expectStatsGolden = (result, name) =>
    expect(`${JSON.stringify(view(result), null, 1)}\n`).toMatchFileSnapshot(`./fixtures/exam-stats-${name}.json`);

  it("管理員、開「讀完一遍」篩選：母體、PR、缺口都只算讀完的人", async () => {
    await withExam(async (tx, seed) => {
      await seed(() => seedStats(tx));
      await expectStatsGolden(await stats(tx, ids.admin, true, " GEN ", 3), "admin-first-round");
    });
  });

  it("管理員、不開篩選但給書卷：統計全算，名單仍標出誰讀完", async () => {
    await withExam(async (tx, seed) => {
      await seed(() => seedStats(tx));
      await expectStatsGolden(await stats(tx, ids.admin, false, "GEN", 3), "admin-book-only");
    });
  });

  it("管理員、沒給書卷：firstRoundDone 是 NULL，notReadCount 是 0", async () => {
    await withExam(async (tx, seed) => {
      await seed(() => seedStats(tx));
      const result = await stats(tx, ids.admin);
      expect(result.overall.notReadCount).toBe(0);
      expect(result.roster.every(row => row.firstRoundDone === null)).toBe(true);
      // 開關開著但書卷空白：等於沒開
      const blank = await stats(tx, ids.admin, true, "   ", 3);
      expect(blank.requireFirstRound).toBe(false);
      expect(blank.readingBook).toBeNull();
      expect(view(blank).roster).toEqual(view(result).roster);
    });
  });

  it("章數沒給或是 0：只有 current_round>=2 才算讀完", async () => {
    await withExam(async (tx, seed) => {
      await seed(() => seedStats(tx));
      for (const chapters of [null, 0]) {
        const flags = Object.fromEntries((await stats(tx, ids.admin, false, "GEN", chapters)).roster.map(row => [row.name.slice(-2), row.firstRoundDone]));
        expect(flags).toMatchObject({ "01": true, "02": false, "03": false, "04": false, "05": false, "06": true, "10": true, "11": true });
      }
    });
  });

  it("牧區長只看自己牧區；成績未公布時看不到 PR", async () => {
    await withExam(async (tx, seed) => {
      await seed(() => seedStats(tx));
      await expectStatsGolden(await stats(tx, S.leader, true, "GEN", 3), "zone-leader-first-round");
    });
  });

  it("會友不能看", async () => {
    await withExam(async (tx, seed) => {
      await seed(() => seedStats(tx));
      await expect(stats(tx, ids.member)).rejects.toThrow(/exam_admin_required/);
    });
  });
});

describe("大測驗作答時間最多算到個人截止時間（#809）", () => {
  /** 建一份作答中的正式作答，started／deadline 是 SQL 時間運算式。 */
  const startAttempt = async (tx, started, deadline) => {
    await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "in_progress", deadline });
    await tx.query(`UPDATE public.exam_attempts SET started_at = ${started} WHERE id = $1`, [EX.attempt]);
  };
  const submit = (tx, reason) => tx.query(
    `SELECT public.exam_submit_attempt($1, '{}'::jsonb, $2, $3)`, [EX.attempt, reason, ids.member]
  );
  /** 會友成績頁、後台名單各自看到的秒數，以及送出時間有沒有保留實際收到的時間。 */
  const seen = async (tx, attemptId = EX.attempt) => {
    const { rows: [row] } = await tx.query(
      `SELECT public.exam_get_my_result($1, $2, $4) AS mine, public.exam_get_stats($1, $3) AS stats`,
      [EX.paper, ids.member, ids.admin, attemptId]
    );
    const { rows: [saved] } = await tx.query(
      `SELECT submitted_at = now() AS received_now, submit_reason FROM public.exam_attempts WHERE id = $1`, [attemptId]
    );
    return {
      mine: row.mine.timeSeconds,
      roster: row.stats.roster.find(item => item.userId === ids.member)?.timeSeconds,
      ...saved
    };
  };

  it("時限內交卷：照實際花的時間", async () => {
    await withExam(async (tx, seed) => {
      await seed(() => startAttempt(tx, "now() - interval '50 minutes'", "now() + interval '50 minutes'"));
      await submit(tx, "manual");
      expect(await seen(tx)).toEqual({ mine: 3000, roster: 3000, received_now: true, submit_reason: "manual" });
    });
  });

  it("時間到很久以後才自動送出：只算到截止時間，送出時間仍是實際收到的時間", async () => {
    await withExam(async (tx, seed) => {
      await seed(() => startAttempt(tx, "now() - interval '9 hours'", "now() - interval '9 hours' + interval '100 minutes'"));
      await submit(tx, "timeout");
      expect(await seen(tx)).toEqual({ mine: 6000, roster: 6000, received_now: true, submit_reason: "timeout" });
    });
  });

  it("沒回來交卷、試卷關閉時才收卷：只算到個人截止時間", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await tx.query(`UPDATE public.exam_papers SET close_at = now() - interval '1 second' WHERE id = $1`, [EX.paper]);
        await startAttempt(tx, "now() - interval '20 hours'", "now() - interval '20 hours' + interval '100 minutes'");
      });
      await tx.query(`SELECT public._exam_close_expired_papers()`);
      expect(await seen(tx)).toEqual({ mine: 6000, roster: 6000, received_now: true, submit_reason: "auto_close" });
    });
  });

  it("晚開考、截止時間被試卷關閉時間提前：以提前後的截止時間為上限", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await tx.query(`UPDATE public.exam_papers SET close_at = now() - interval '40 seconds' WHERE id = $1`, [EX.paper]);
        await startAttempt(tx, "now() - interval '30 minutes 40 seconds'", "now() - interval '40 seconds'");
      });
      await tx.query(`SELECT public._exam_close_expired_papers()`);
      expect(await seen(tx)).toMatchObject({ mine: 1800, roster: 1800 });
    });
  });

  it("重作練習沒有作答時限，不套上限：舊練習存的截止時間偏早（0124 之前），到期收卷仍照實際算", async () => {
    await withExam(async (tx, seed) => {
      await seed(async () => {
        await tx.query(`UPDATE public.exam_papers SET status = 'closed', close_at = now() - interval '1 day' WHERE id = $1`, [EX.paper]);
        await seedExamAttempt(tx, EX.attempt, EX.paper, ids.member, { status: "submitted" });
        await seedExamAttempt(tx, EX.practice, EX.paper, ids.member, {
          status: "in_progress", kind: "practice", officialId: EX.attempt, deadline: "now() - interval '1 day'"
        });
        await tx.query(`UPDATE public.exam_attempts SET started_at = now() - interval '25 hours' WHERE id = $1`, [EX.practice]);
      });
      await tx.query(`SELECT public._exam_close_expired_papers()`);
      expect(await seen(tx, EX.practice)).toMatchObject({ mine: 90000, submit_reason: "auto_close" });
    });
  });
});

describe("測驗相關索引（#675）", () => {
  it("新索引都建好；重複的都刪了，涵蓋它們的唯一索引都還在", async () => {
    const { rows } = await db.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`);
    const names = new Set(rows.map(row => row.indexname));
    for (const name of [
      "idx_quiz_publications_quiz_id", "idx_reading_teams_carried_from_team_id",
      "idx_exam_attempts_paper_is_test", "idx_exam_attempts_official_attempt_id",
      "exam_questions_paper_id_section_position_key", "quiz_publications_global_plan_id_quiz_date_small_group_id_key",
      "exam_answers_attempt_id_question_id_key", "lightning_quiz_attempts_question_id_user_id_key",
      "verse_notes_user_id_book_chapter_verse_key", "highlights_user_id_book_chapter_verse_key"
    ]) expect(names.has(name), name).toBe(true);
    for (const name of [
      "idx_exam_questions_paper", "idx_quiz_publications_plan_date_group", "idx_exam_answers_attempt",
      "idx_lightning_quiz_attempts_question", "idx_verse_notes_user_chapter", "idx_highlights_user_chapter"
    ]) expect(names.has(name), name).toBe(false);
  });
});

describe("批次提醒未報名者（send_plan_join_invitations_batch，#676）", () => {
  const person = n => `20000000-0000-4000-8000-0000000676${String(n).padStart(2, "0")}`;
  const STAGE_PLAN_KEY = "stage-676";
  const OTHER_PRESET_PLAN = "40000000-0000-4000-8000-000000000676";
  // 收件人：組織三層都分得開，才測得出每個角色的範圍
  const R = {
    sameGroup: person(1),
    otherGroup: person(2),
    otherZone: person(3),
    otherRegion: person(4),
    inactive: person(5),
    joined: person(6),
    joinedByPreset: person(7),
    noOrg: person(8),
    unknown: "20000000-0000-4000-8000-000000067699"
  };
  // 發送者：含「管理範圍是空的」三種，一定要 fail closed
  const A = {
    pastor: person(20),
    greatManaged: person(21),
    greatFallback: person(22),
    greatEmpty: person(23),
    zoneManaged: person(24),
    zoneFallback: person(25),
    zoneEmpty: person(26),
    groupManaged: person(27),
    groupFallback: person(28),
    groupEmpty: person(29),
    otherZoneLeader: person(30),
    member: person(31)
  };

  const addPerson = (tx, id, role, { region = "", zone = "", group = "", managedRegions = "", managedZones = "", managedGroups = "", active = true } = {}) => tx.query(
    `INSERT INTO public.profiles (id, name, role_id, great_region, pastoral_zone, small_group, managed_regions, managed_zones, managed_groups, is_active)
     SELECT $1, '測試會友 0676', definition.id, $3, $4, $5, $6, $7, $8, $9 FROM public.role_definitions AS definition WHERE definition.code = $2`,
    [id, role, region, zone, group, managedRegions, managedZones, managedGroups, active]
  );

  const seedPeople = async tx => {
    const home = { region: "大區 A", zone: "牧區 A-1", group: "小組 A-1-1" };
    await addPerson(tx, R.sameGroup, "member", home);
    await addPerson(tx, R.otherGroup, "member", { ...home, group: "小組 A-1-2" });
    await addPerson(tx, R.otherZone, "member", { region: "大區 A", zone: "牧區 A-2", group: "小組 A-2-1" });
    await addPerson(tx, R.otherRegion, "member", { region: "大區 B", zone: "牧區 B-1", group: "小組 B-1-1" });
    await addPerson(tx, R.inactive, "member", { ...home, active: false });
    await addPerson(tx, R.joined, "member", home);
    await addPerson(tx, R.joinedByPreset, "member", home);
    await addPerson(tx, R.noOrg, "member");

    await addPerson(tx, A.pastor, "pastor");
    await addPerson(tx, A.greatManaged, "great_zone_leader", { region: "大區 B", managedRegions: "大區 A" });
    await addPerson(tx, A.greatFallback, "great_zone_leader", { region: "大區 A" });
    await addPerson(tx, A.greatEmpty, "great_zone_leader");
    await addPerson(tx, A.zoneManaged, "zone_leader", { zone: "牧區 B-1", managedZones: "牧區 A-1, 牧區 A-2" });
    await addPerson(tx, A.zoneFallback, "zone_leader", { zone: "牧區 A-1" });
    await addPerson(tx, A.zoneEmpty, "zone_leader");
    await addPerson(tx, A.groupManaged, "group_leader", { group: "小組 B-1-1", managedGroups: "小組 A-1-1" });
    await addPerson(tx, A.groupFallback, "group_leader", { group: "小組 A-1-1" });
    await addPerson(tx, A.groupEmpty, "group_leader");
    await addPerson(tx, A.otherZoneLeader, "zone_leader", { zone: "牧區 B-1" });
    await addPerson(tx, A.member, "member", home);

    await tx.query(
      `INSERT INTO public.global_plans (id, name, start_date, end_date, target_books) VALUES ($1, '另一個計畫', '2026-09-01', '2026-12-31', ARRAY['GEN'])`,
      [OTHER_PRESET_PLAN]
    );
    await tx.query(
      `INSERT INTO public.reading_plans (user_id, global_plan_id, name, start_date, end_date, target_books)
       SELECT $1, id, name, start_date, end_date, target_books FROM public.global_plans WHERE id = $2`,
      [R.joined, ids.plan]
    );
    await tx.query(
      `INSERT INTO public.reading_plans (user_id, global_plan_id, preset_key, name, start_date, end_date, target_books)
       SELECT $1, id, $3, name, start_date, end_date, target_books FROM public.global_plans WHERE id = $2`,
      [R.joinedByPreset, OTHER_PRESET_PLAN, STAGE_PLAN_KEY]
    );
  };

  const batch = async (tx, actorId, recipientIds, planKey = STAGE_PLAN_KEY, planId = ids.plan) => (await tx.query(
    `SELECT public.send_plan_join_invitations_batch(p_global_plan_id => $1, p_recipient_ids => $2::uuid[], p_plan_key => $3, p_actor_id => $4) AS result`,
    [planId, recipientIds, planKey, actorId]
  )).rows[0].result.results;
  const single = async (tx, actorId, recipientId, planKey = STAGE_PLAN_KEY) => (await tx.query(
    `SELECT public.send_plan_join_invitation($1, $2, $3, $4) AS result`,
    [ids.plan, recipientId, planKey, actorId]
  )).rows[0].result;
  const statusById = results => Object.fromEntries(results.map(row => [row.recipient_id, row.status]));
  const reminders = async (tx, senderId) => (await tx.query(
    `SELECT sender_id, recipient_id, global_plan_id, plan_key, reason, message, status, sent_on::text AS sent_on
     FROM public.care_reminders WHERE sender_id = $1 ORDER BY recipient_id`,
    [senderId]
  )).rows;
  const uuids = count => Array.from({ length: count }, (_, index) =>
    `90000000-0000-4000-8000-${String(index).padStart(12, "0")}`);

  // 單筆的結果換成批次的狀態名稱，兩邊才比得起來
  const SINGLE_ERROR_STATUS = {
    plan_invitation_recipient_not_found: "not_found",
    plan_invitation_self_not_allowed: "self",
    plan_member_outside_scope: "outside_scope",
    plan_invitation_recipient_already_joined: "already_joined"
  };
  const singleStatus = async (tx, actorId, recipientId) => {
    await tx.exec("SAVEPOINT single_676");
    try {
      const result = await single(tx, actorId, recipientId);
      return result.sent ? "sent" : "duplicate";
    } catch (error) {
      const code = Object.keys(SINGLE_ERROR_STATUS).find(key => String(error.message).includes(key));
      if (!code) throw error;
      return SINGLE_ERROR_STATUS[code];
    } finally {
      await tx.exec("ROLLBACK TO SAVEPOINT single_676");
    }
  };

  it("每個角色、每種收件人，結果都跟單筆 RPC 一樣（含空範圍 fail closed）", async () => {
    await asService(async tx => {
      await seedPeople(tx);
      const recipients = Object.values(R);
      const actors = [ids.admin, ...Object.values(A).filter(id => id !== A.member)];
      const seen = new Set();
      for (const actorId of actors) {
        const everyone = [...recipients, actorId];
        await tx.exec("SAVEPOINT batch_676");
        const results = statusById(await batch(tx, actorId, everyone));
        await tx.exec("ROLLBACK TO SAVEPOINT batch_676");
        for (const recipientId of everyone) {
          expect(results[recipientId], `actor ${actorId} → ${recipientId}`).toBe(await singleStatus(tx, actorId, recipientId));
          seen.add(results[recipientId]);
        }
      }
      // 這張表真的走過每一種結果，不是全部同一個答案剛好相等
      expect([...seen].sort()).toEqual(["already_joined", "not_found", "outside_scope", "self", "sent"]);
    });
  }, 60_000);

  it("超範圍的人明確回 outside_scope、不寫入；同一批範圍內的人照送", async () => {
    await asService(async tx => {
      await seedPeople(tx);
      const results = statusById(await batch(tx, A.zoneFallback, [R.sameGroup, R.otherGroup, R.otherZone, R.otherRegion]));
      expect(results).toEqual({
        [R.sameGroup]: "sent",
        [R.otherGroup]: "sent",
        [R.otherZone]: "outside_scope",
        [R.otherRegion]: "outside_scope"
      });
      expect((await reminders(tx, A.zoneFallback)).map(row => row.recipient_id).sort()).toEqual([R.sameGroup, R.otherGroup].sort());
    });
  });

  it.each([
    ["大區長", "greatEmpty"],
    ["區長", "zoneEmpty"],
    ["小組長", "groupEmpty"]
  ])("%s沒有管理範圍：所有人都 outside_scope、一筆都不寫（連組織也空白的人）", async (_label, key) => {
    await asService(async tx => {
      await seedPeople(tx);
      const results = await batch(tx, A[key], [R.sameGroup, R.otherRegion, R.noOrg]);
      expect(results.map(row => row.status)).toEqual(["outside_scope", "outside_scope", "outside_scope"]);
      expect(await reminders(tx, A[key])).toEqual([]);
    });
  });

  it("寫進去的內容和單筆完全一樣（訊息由伺服器決定）", async () => {
    await asService(async tx => {
      await seedPeople(tx);
      await single(tx, A.pastor, R.sameGroup);
      await batch(tx, A.greatFallback, [R.sameGroup]);
      const [fromSingle] = await reminders(tx, A.pastor);
      const [fromBatch] = await reminders(tx, A.greatFallback);
      expect({ ...fromBatch, sender_id: null }).toEqual({ ...fromSingle, sender_id: null });
      expect(fromBatch).toMatchObject({
        sender_id: A.greatFallback,
        plan_key: `plan-invite:${ids.plan}`,
        reason: "encouragement",
        message: "邀請你加入「測試計畫」讀經計畫，一起開始讀經吧！",
        status: "unread"
      });
    });
  });

  it("今天已提醒的人不重複：批次再送、單筆先送都回 duplicate；別的發送者、昨天的不算", async () => {
    await asService(async tx => {
      await seedPeople(tx);
      expect(statusById(await batch(tx, A.pastor, [R.sameGroup]))).toEqual({ [R.sameGroup]: "sent" });
      expect(statusById(await batch(tx, A.pastor, [R.sameGroup, R.otherGroup]))).toEqual({ [R.sameGroup]: "duplicate", [R.otherGroup]: "sent" });
      expect(await reminders(tx, A.pastor)).toHaveLength(2);

      // 批次送過 → 單筆看得到
      expect(await single(tx, A.pastor, R.otherGroup)).toEqual({ sent: false, duplicate: true });
      // 單筆送過 → 批次看得到
      await single(tx, A.pastor, R.otherZone);
      expect(statusById(await batch(tx, A.pastor, [R.otherZone]))).toEqual({ [R.otherZone]: "duplicate" });

      // 去重是每位發送者各自算，跟單筆的唯一鍵一樣
      expect(statusById(await batch(tx, A.greatFallback, [R.sameGroup]))).toEqual({ [R.sameGroup]: "sent" });

      // 昨天提醒過的，今天可以再提醒
      await tx.query(
        `INSERT INTO public.care_reminders (sender_id, recipient_id, global_plan_id, plan_key, reason, message, status, sent_on)
         VALUES ($1, $2, $3, $4, 'encouragement', '昨天的提醒', 'unread', CURRENT_DATE - 1)`,
        [A.pastor, R.otherRegion, ids.plan, `plan-invite:${ids.plan}`]
      );
      expect(statusById(await batch(tx, A.pastor, [R.otherRegion]))).toEqual({ [R.otherRegion]: "sent" });
    });
  });

  it("重複的 id 只算一次、NULL 略過；空名單回空結果", async () => {
    await asService(async tx => {
      await seedPeople(tx);
      const results = await batch(tx, A.pastor, [R.sameGroup, R.sameGroup, null, R.sameGroup]);
      expect(results).toEqual([{ recipient_id: R.sameGroup, status: "sent" }]);
      expect(await reminders(tx, A.pastor)).toHaveLength(1);
      expect(await batch(tx, A.pastor, [])).toEqual([]);
      expect(await batch(tx, A.pastor, null)).toEqual([]);
    });
  });

  it(`上限 ${PLAN_INVITE_BATCH_MAX_RECIPIENTS} 人（跟前端分批一致），算的是去重後的人數`, async () => {
    await asService(async tx => {
      const atLimit = await batch(tx, ids.admin, uuids(PLAN_INVITE_BATCH_MAX_RECIPIENTS));
      expect(atLimit).toHaveLength(PLAN_INVITE_BATCH_MAX_RECIPIENTS);
      expect(new Set(atLimit.map(row => row.status))).toEqual(new Set(["not_found"]));
      const withDuplicates = await batch(tx, ids.admin, [...uuids(PLAN_INVITE_BATCH_MAX_RECIPIENTS), ...uuids(10)]);
      expect(withDuplicates).toHaveLength(PLAN_INVITE_BATCH_MAX_RECIPIENTS);
    });
    await expect(asService(tx => batch(tx, ids.admin, uuids(PLAN_INVITE_BATCH_MAX_RECIPIENTS + 1))))
      .rejects.toThrow(/plan_invitation_batch_too_large/);
  }, 60_000);

  it("超過上限整批不寫", async () => {
    await asService(async tx => {
      await seedPeople(tx);
      await tx.exec("SAVEPOINT too_large_676");
      await expect(batch(tx, A.pastor, [R.sameGroup, ...uuids(PLAN_INVITE_BATCH_MAX_RECIPIENTS)]))
        .rejects.toThrow(/plan_invitation_batch_too_large/);
      await tx.exec("ROLLBACK TO SAVEPOINT too_large_676");
      expect(await reminders(tx, A.pastor)).toEqual([]);
    });
  });

  it("身分：沒帶 actor、不存在的 actor、一般會友都拒絕", async () => {
    await expect(asService(tx => batch(tx, null, [ids.member]))).rejects.toThrow(/profile_required/);
    await expect(asService(tx => batch(tx, person(98), [ids.member]))).rejects.toThrow(/profile_required/);
    await expect(asService(tx => batch(tx, ids.member, [ids.other]))).rejects.toThrow(/plan_management_scope_required/);
  });

  it("計畫不存在回 plan_not_found", async () => {
    await expect(asService(tx => batch(tx, ids.admin, [ids.member], "", "40000000-0000-4000-8000-00000000dead")))
      .rejects.toThrow(/plan_not_found/);
  });

  it("只開給 service_role：client 不能直接呼叫，也不能傳別人的 actor", async () => {
    const { rows } = await db.query(
      `SELECT has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
              has_function_privilege('service_role', p.oid, 'EXECUTE') AS service
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'send_plan_join_invitations_batch'`
    );
    expect(rows).toEqual([{ anon: false, authenticated: false, service: true }]);
    await expect(as("authenticated", { sub: ids.adminAuth }, tx => batch(tx, null, [ids.member])))
      .rejects.toThrow(/permission denied/);
    await expect(as("authenticated", { sub: ids.memberAuth }, tx => batch(tx, ids.admin, [ids.other])))
      .rejects.toThrow(/permission denied/);
    await expect(as("anon", {}, tx => batch(tx, ids.admin, [ids.other])))
      .rejects.toThrow(/permission denied/);
  });
});

describe("克勞斯店家查看兌換紀錄（#679）", () => {
  const SEED_WEEK = "2026-09-21";
  const NOT_ON_LIST_MS = 4567;
  const MERCHANT_KEYS = ["amount", "code", "expiresOn", "name", "rank", "redeemedAt", "redeemedVia", "riseDate", "status"];
  const one = async (tx, sql, params) => (await tx.query(sql, params)).rows[0];

  // 登入過的帳號（有 user_identities）才能被指定；ids.other 預設沒有身分。
  const addIdentity = (tx, profileId, sub) => tx.query(
    `INSERT INTO public.user_identities (profile_id, provider, provider_user_id, is_primary) VALUES ($1, 'logto', $2, TRUE)`,
    [profileId, sub]
  );
  const setMerchant = async (tx, profileId, enabled, actorId = ids.admin) =>
    (await one(tx, `SELECT public.admin_set_voucher_merchant($1, $2, $3) AS r`, [profileId, enabled, actorId])).r;
  const access = async (tx, actorId) =>
    (await one(tx, `SELECT public.get_my_voucher_merchant_access($1) AS r`, [actorId])).r;
  const list = async (tx, actorId, month = null) =>
    (await one(tx, `SELECT public.get_voucher_merchant_vouchers($1, $2) AS r`, [month, actorId])).r;
  const lookup = async (tx, actorId, code) =>
    (await one(tx, `SELECT public.lookup_voucher_merchant_code($1, $2) AS r`, [code, actorId])).r;
  const candidates = async (tx, query, actorId = ids.admin) =>
    (await one(tx, `SELECT public.admin_search_voucher_merchant_candidates($1, $2) AS r`, [query, actorId])).r;
  const merchants = async (tx, actorId = ids.admin) =>
    (await one(tx, `SELECT public.admin_list_voucher_merchants($1) AS r`, [actorId])).r;

  // 四張券：可使用／已兌換（本人）／已過期／已作廢，都是 member 得的；店家是 other。
  const seedVouchers = async tx => {
    await tx.query(
      `INSERT INTO public.lightning_quiz_week_rankings (week_start, entries, display_days, display_until)
       VALUES ($1::date, $2::jsonb, 1, $1::date + 7)`,
      [SEED_WEEK, JSON.stringify(["2026-09-21", "2026-09-22", "2026-09-23", "2026-09-24"].map(riseDate => ({
        riseDate,
        winners: [{ rank: 1, userId: ids.member, name: "得獎者甲", pastoralZone: "牧區 A-1", elapsedMs: NOT_ON_LIST_MS }]
      })))]
    );
    const { rows } = await tx.query(`SELECT id, code, rise_date::text AS rise_date FROM public.lightning_quiz_vouchers ORDER BY rise_date`);
    const [available, redeemed, expired, voided] = rows;
    await tx.query(`UPDATE public.lightning_quiz_vouchers SET redeemed_at = NOW(), redeemed_by = $2, redeemed_via = 'self' WHERE id = $1`, [redeemed.id, ids.member]);
    await tx.query(`UPDATE public.lightning_quiz_vouchers SET expires_on = (NOW() AT TIME ZONE 'Asia/Taipei')::date - 1 WHERE id = $1`, [expired.id]);
    await tx.query(`UPDATE public.lightning_quiz_vouchers SET voided_at = NOW() WHERE id = $1`, [voided.id]);
    return { available, redeemed, expired, voided };
  };
  const asMerchant = fn => asService(async tx => {
    await addIdentity(tx, ids.other, "merchant-sub-other");
    await setMerchant(tx, ids.other, true);
    return fn(tx);
  });
  const auditRows = async (tx, actionLike) => {
    await tx.exec("RESET ROLE");
    const { rows } = await tx.query(
      `SELECT action, result, actor_id, actor_role, source, target_user_id, target_id, changes, detail
       FROM audit.admin_events WHERE action LIKE $1 ORDER BY id`,
      [actionLike]
    );
    return rows;
  };
  const thisMonth = tx => one(tx, `SELECT to_char(NOW() AT TIME ZONE 'Asia/Taipei', 'YYYY-MM') AS m`).then(row => row.m);

  describe("權限", () => {
    it("一般會友沒有入口，直接呼叫清單與查碼都被拒絕", async () => {
      expect(await asService(tx => access(tx, ids.member))).toEqual({ isMerchant: false });
      await expect(asService(tx => list(tx, ids.member))).rejects.toThrow(/voucher_merchant_required/);
      await expect(asService(tx => lookup(tx, ids.member, "ABCDEF"))).rejects.toThrow(/voucher_merchant_required/);
    });

    it("系統管理員沒有被指定也不算店家", async () => {
      expect(await asService(tx => access(tx, ids.admin))).toEqual({ isMerchant: false });
      await expect(asService(tx => list(tx, ids.admin))).rejects.toThrow(/voucher_merchant_required/);
    });

    it("沒有帶呼叫者一律拒絕", async () => {
      await expect(asService(tx => tx.query(`SELECT public.get_voucher_merchant_vouchers(NULL, NULL)`))).rejects.toThrow(/profile_required/);
      await expect(asService(tx => tx.query(`SELECT public.lookup_voucher_merchant_code('ABCDEF', NULL)`))).rejects.toThrow(/profile_required/);
    });

    it("指定後查得到；移除後立刻查不到", async () => {
      const outcome = await asMerchant(async tx => {
        const before = await access(tx, ids.other);
        await seedVouchers(tx);
        const listed = await list(tx, ids.other);
        await setMerchant(tx, ids.other, false);
        const after = await access(tx, ids.other);
        await tx.query("SAVEPOINT s");
        const listError = await list(tx, ids.other).then(() => null, error => String(error.message));
        await tx.query("ROLLBACK TO SAVEPOINT s");
        const lookupError = await lookup(tx, ids.other, "ABCDEF").then(() => null, error => String(error.message));
        await tx.query("ROLLBACK TO SAVEPOINT s");
        return { before, listed, after, listError, lookupError };
      });
      expect(outcome.before).toEqual({ isMerchant: true });
      expect(outcome.listed.vouchers.length).toBeGreaterThan(0);
      expect(outcome.after).toEqual({ isMerchant: false });
      expect(outcome.listError).toMatch(/voucher_merchant_required/);
      expect(outcome.lookupError).toMatch(/voucher_merchant_required/);
    });

    it("帳號停用的店家查不到", async () => {
      await expect(asMerchant(async tx => {
        await tx.query(`UPDATE public.profiles SET is_active = FALSE WHERE id = $1`, [ids.other]);
        return list(tx, ids.other);
      })).rejects.toThrow(/profile_required/);
    });

    it("函式與資料表只給 service_role：anon／authenticated 都不能直接碰", async () => {
      const { rows } = await db.query(
        `SELECT p.proname,
                has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
                has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
                has_function_privilege('service_role', p.oid, 'EXECUTE') AS service
         FROM pg_proc p
         WHERE p.proname IN ('get_my_voucher_merchant_access', 'get_voucher_merchant_vouchers', 'lookup_voucher_merchant_code',
                             'admin_list_voucher_merchants', 'admin_search_voucher_merchant_candidates', 'admin_set_voucher_merchant',
                             '_lightning_quiz_voucher_merchant_json', '_lightning_quiz_require_voucher_merchant',
                             '_voucher_merchant_assert_admin', '_voucher_merchant_list_json')`
      );
      expect(rows).toHaveLength(10);
      rows.forEach(row => expect(row, row.proname).toMatchObject({ anon: false, authenticated: false, service: true }));

      const { rows: tables } = await db.query(
        `SELECT c.relname, c.relrowsecurity AS rls,
                has_table_privilege('anon', c.oid, 'SELECT') AS anon,
                has_table_privilege('authenticated', c.oid, 'SELECT') AS authenticated,
                has_table_privilege('service_role', c.oid, 'SELECT') AS service
         FROM pg_class c
         WHERE c.relname IN ('lightning_quiz_voucher_merchants', 'lightning_quiz_voucher_lookup_limits') AND c.relkind = 'r'`
      );
      expect(tables).toHaveLength(2);
      tables.forEach(row => expect(row, row.relname).toMatchObject({ rls: true, anon: false, authenticated: false, service: true }));
    });
  });

  describe("清單", () => {
    it("每張券只回白名單欄位，沒有牧區、秒數、會員 ID、管理員姓名", async () => {
      const { result, redeemed } = await asMerchant(async tx => {
        const seeded = await seedVouchers(tx);
        return { result: await list(tx, ids.other), redeemed: seeded.redeemed };
      });
      expect(Object.keys(result).sort()).toEqual(["month", "months", "summary", "today", "truncated", "vouchers"]);
      expect(result.vouchers.length).toBeGreaterThan(0);
      result.vouchers.forEach(voucher => expect(Object.keys(voucher).sort()).toEqual(MERCHANT_KEYS));
      const text = JSON.stringify(result);
      for (const forbidden of ["牧區 A-1", ids.member, redeemed.id, "pastoralZone", "elapsedMs", "userId", "redeemedBy", "redeemedByName", "測試管理員", String(NOT_ON_LIST_MS)]) {
        expect(text, forbidden).not.toContain(forbidden);
      }
    });

    it("回可使用、已兌換、已過期；已作廢不回；月對帳只算已兌換", async () => {
      const outcome = await asMerchant(async tx => {
        const seeded = await seedVouchers(tx);
        const month = await thisMonth(tx);
        return { seeded, month, result: await list(tx, ids.other, month) };
      });
      const byCode = Object.fromEntries(outcome.result.vouchers.map(voucher => [voucher.code, voucher]));
      expect(byCode[outcome.seeded.available.code].status).toBe("available");
      expect(byCode[outcome.seeded.redeemed.code]).toMatchObject({ status: "redeemed", redeemedVia: "self", amount: 100, rank: 1, name: "得獎者甲" });
      expect(byCode[outcome.seeded.expired.code].status).toBe("expired");
      expect(byCode[outcome.seeded.voided.code]).toBeUndefined();
      expect(outcome.result.vouchers.map(voucher => voucher.status)).not.toContain("void");
      expect(outcome.result.summary).toEqual({ redeemedCount: 1, redeemedAmount: 100 });
      expect(outcome.result.month).toBe(outcome.month);
      expect(outcome.result.months).toContain(outcome.month);
    });

    it("已兌換的券算兌換月，其他算發券月；別的月份查不到", async () => {
      const outcome = await asMerchant(async tx => {
        const seeded = await seedVouchers(tx);
        await tx.query(`UPDATE public.lightning_quiz_vouchers SET redeemed_at = '2026-08-31T16:30:00Z' WHERE id = $1`, [seeded.redeemed.id]); // 台灣 9/1 00:30
        await tx.query(`UPDATE public.lightning_quiz_vouchers SET issued_at = '2026-07-15T00:00:00Z' WHERE id = $1`, [seeded.available.id]);
        return {
          seeded,
          sept: await list(tx, ids.other, "2026-09"),
          july: await list(tx, ids.other, "2026-07"),
          empty: await list(tx, ids.other, "2020-01")
        };
      });
      expect(outcome.sept.vouchers.map(v => v.code)).toEqual([outcome.seeded.redeemed.code]);
      expect(outcome.sept.summary).toEqual({ redeemedCount: 1, redeemedAmount: 100 });
      expect(outcome.july.vouchers.map(v => v.code)).toEqual([outcome.seeded.available.code]);
      expect(outcome.july.summary).toEqual({ redeemedCount: 0, redeemedAmount: 0 });
      expect(outcome.empty.vouchers).toEqual([]);
      expect(outcome.sept.months).toEqual(expect.arrayContaining(["2026-09", "2026-07"]));
      expect(outcome.empty.months).toContain("2020-01");
    });

    it("教會補記顯示 redeemedVia = admin，不帶管理員", async () => {
      const voucher = await asMerchant(async tx => {
        const seeded = await seedVouchers(tx);
        await tx.query(`SELECT public.admin_set_lightning_quiz_voucher_redeemed($1, TRUE, $2)`, [seeded.available.id, ids.admin]);
        return (await lookup(tx, ids.other, seeded.available.code)).voucher;
      });
      expect(voucher).toMatchObject({ status: "redeemed", redeemedVia: "admin" });
      expect(Object.keys(voucher).sort()).toEqual(MERCHANT_KEYS);
    });

    it("月份格式不對就拒絕", async () => {
      await expect(asMerchant(tx => list(tx, ids.other, "2026-13"))).rejects.toThrow(/voucher_merchant_invalid_month/);
      await expect(asMerchant(tx => list(tx, ids.other, "x; DROP"))).rejects.toThrow(/voucher_merchant_invalid_month/);
    });

    it("看名單記一筆稽核（月份、筆數），不記內容", async () => {
      const rows = await asMerchant(async tx => {
        await seedVouchers(tx);
        const month = await thisMonth(tx);
        await list(tx, ids.other, month);
        return auditRows(tx, "voucher_merchant.view_list");
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ result: "ok", actor_id: ids.other, actor_role: "member", source: "nlc-data" });
      expect(rows[0].detail.rows).toBeGreaterThan(0);
      expect(JSON.stringify(rows[0])).not.toContain("得獎者甲");
    });
  });

  describe("查兌換碼", () => {
    it("查得到可使用／已兌換／已過期，不受月份限制，只回白名單欄位", async () => {
      const outcome = await asMerchant(async tx => {
        const seeded = await seedVouchers(tx);
        await tx.query(`UPDATE public.lightning_quiz_vouchers SET issued_at = '2020-01-01T00:00:00Z' WHERE id = $1`, [seeded.available.id]);
        return {
          available: await lookup(tx, ids.other, seeded.available.code),
          redeemed: await lookup(tx, ids.other, seeded.redeemed.code),
          expired: await lookup(tx, ids.other, seeded.expired.code)
        };
      });
      expect(outcome.available).toMatchObject({ found: true, rateLimited: false, voucher: { status: "available" } });
      expect(outcome.redeemed.voucher.status).toBe("redeemed");
      expect(outcome.expired.voucher.status).toBe("expired");
      Object.values(outcome).forEach(result => {
        expect(Object.keys(result.voucher).sort()).toEqual(MERCHANT_KEYS);
        expect(JSON.stringify(result)).not.toContain("牧區 A-1");
      });
    });

    it("已作廢和不存在的回應一模一樣", async () => {
      const outcome = await asMerchant(async tx => {
        const { voided } = await seedVouchers(tx);
        return { voided: await lookup(tx, ids.other, voided.code), missing: await lookup(tx, ids.other, "ZZZZZZ") };
      });
      expect(outcome.voided).toEqual({ found: false, rateLimited: false, voucher: null });
      expect(outcome.missing).toEqual(outcome.voided);
    });

    it("小寫、空白、連字號都認得；格式不對不查也不算失敗次數", async () => {
      const outcome = await asMerchant(async tx => {
        const { available } = await seedVouchers(tx);
        const spaced = `${available.code.slice(0, 3)}- ${available.code.slice(3).toLowerCase()}`;
        const found = await lookup(tx, ids.other, spaced);
        const badFormat = [];
        for (const code of ["ABC", "ABCDEFG", "ABCDE0", "ABCDEI", "ABCDEL", "ABCDEO", "ABCDE1", "%%%%%%", "______", "", "A".repeat(500)]) {
          badFormat.push(await lookup(tx, ids.other, code));
        }
        const nullCode = await lookup(tx, ids.other, null);
        const limit = (await tx.query(`SELECT failed_count FROM public.lightning_quiz_voucher_lookup_limits WHERE profile_id = $1`, [ids.other])).rows[0];
        return { found, badFormat, nullCode, limit };
      });
      expect(outcome.found.found).toBe(true);
      outcome.badFormat.forEach(result => expect(result).toEqual({ found: false, rateLimited: false, voucher: null }));
      expect(outcome.nullCode).toEqual({ found: false, rateLimited: false, voucher: null });
      expect(outcome.limit?.failed_count ?? 0).toBe(0);
    });

    it("每小時猜錯 20 次就鎖住，連對的碼也查不到；時段過了才恢復；查到不算次數", async () => {
      const outcome = await asMerchant(async tx => {
        const { available, voided } = await seedVouchers(tx);
        // 查到的不算失敗
        for (let i = 0; i < 5; i += 1) await lookup(tx, ids.other, available.code);
        // 已作廢的算失敗（和不存在一樣）
        await lookup(tx, ids.other, voided.code);
        for (let i = 0; i < 17; i += 1) await lookup(tx, ids.other, "ZZZZZZ");
        const nineteenth = await lookup(tx, ids.other, "ZZZZZZ");
        const stillOk = await lookup(tx, ids.other, available.code);
        const twentieth = await lookup(tx, ids.other, "ZZZZZY");
        const locked = await lookup(tx, ids.other, available.code);
        const lockedBad = await lookup(tx, ids.other, "ABC");
        await tx.query(`UPDATE public.lightning_quiz_voucher_lookup_limits SET window_started_at = NOW() - INTERVAL '61 minutes' WHERE profile_id = $1`, [ids.other]);
        const reset = await lookup(tx, ids.other, available.code);
        return { nineteenth, stillOk, twentieth, locked, lockedBad, reset };
      });
      expect(outcome.nineteenth.found).toBe(false);
      expect(outcome.nineteenth.rateLimited).toBe(false);
      expect(outcome.stillOk.found).toBe(true);
      expect(outcome.twentieth).toEqual({ found: false, rateLimited: false, voucher: null });
      expect(outcome.locked).toEqual({ found: false, rateLimited: true, voucher: null });
      expect(outcome.lockedBad).toEqual({ found: false, rateLimited: true, voucher: null });
      expect(outcome.reset.found).toBe(true);
    });

    it("每次查詢記稽核：查到、查不到、被鎖；格式不對不記", async () => {
      const rows = await asMerchant(async tx => {
        const { available, voided } = await seedVouchers(tx);
        await lookup(tx, ids.other, available.code);
        await lookup(tx, ids.other, voided.code);
        await lookup(tx, ids.other, "ABC");
        await tx.query(`INSERT INTO public.lightning_quiz_voucher_lookup_limits (profile_id, window_started_at, failed_count)
                        VALUES ($1, NOW(), 20) ON CONFLICT (profile_id) DO UPDATE SET failed_count = 20`, [ids.other]);
        await lookup(tx, ids.other, available.code);
        return auditRows(tx, "voucher_merchant.lookup");
      });
      expect(rows.map(row => [row.result, row.detail.found])).toEqual([["ok", true], ["ok", false], ["denied", false]]);
      rows.forEach(row => expect(row.actor_id).toBe(ids.other));
    });
  });

  describe("管理員增刪", () => {
    it("只有系統管理員能查、搜尋、指定", async () => {
      await expect(asService(tx => merchants(tx, ids.member))).rejects.toThrow(/lightning_quiz_admin_required/);
      await expect(asService(tx => candidates(tx, "測試", ids.member))).rejects.toThrow(/lightning_quiz_admin_required/);
      await expect(asService(tx => setMerchant(tx, ids.member, true, ids.member))).rejects.toThrow(/lightning_quiz_admin_required/);
      // 牧者（雲柱其他管理函式放行）也不行
      await expect(asService(async tx => {
        await tx.query(`UPDATE public.profiles SET role_id = (SELECT id FROM public.role_definitions WHERE code = 'pastor') WHERE id = $1`, [ids.member]);
        return setMerchant(tx, ids.other, true, ids.member);
      })).rejects.toThrow(/lightning_quiz_admin_required/);
    });

    it("沒登入過（沒有 user_identities）、帳號停用、不存在的都不能指定", async () => {
      await expect(asService(tx => setMerchant(tx, ids.other, true))).rejects.toThrow(/voucher_merchant_not_eligible/);
      await expect(asService(async tx => {
        await addIdentity(tx, ids.other, "merchant-sub-other");
        await tx.query(`UPDATE public.profiles SET is_active = FALSE WHERE id = $1`, [ids.other]);
        return setMerchant(tx, ids.other, true);
      })).rejects.toThrow(/voucher_merchant_not_eligible/);
      await expect(asService(tx => setMerchant(tx, "21000000-0000-4000-8000-0000000000fe", true))).rejects.toThrow(/voucher_merchant_not_eligible/);
    });

    it("搜尋只找登入過、啟用中的帳號，email 遮罩，標出已指定", async () => {
      const outcome = await asService(async tx => {
        const none = await candidates(tx, "測試會友 0002");
        await addIdentity(tx, ids.other, "merchant-sub-other");
        await tx.query(`UPDATE public.profiles SET email = 'merchant-shop@example.invalid' WHERE id = $1`, [ids.other]);
        const before = await candidates(tx, "測試會友 0002");
        const byEmail = await candidates(tx, "merchant-shop");
        await setMerchant(tx, ids.other, true);
        const after = await candidates(tx, "測試會友 0002");
        await tx.query("SAVEPOINT s");
        const tooShortError = await candidates(tx, "a").then(() => null, error => String(error.message));
        await tx.query("ROLLBACK TO SAVEPOINT s");
        const wildcardError = await candidates(tx, "%%").then(() => null, error => String(error.message));
        await tx.query("ROLLBACK TO SAVEPOINT s");
        return { none, before, byEmail, after, tooShortError, wildcardError };
      });
      expect(outcome.none.candidates).toEqual([]);
      expect(outcome.before.candidates).toHaveLength(1);
      expect(outcome.before.candidates[0]).toMatchObject({ profileId: ids.other, name: "測試會友 0002", isMerchant: false });
      expect(outcome.byEmail.candidates[0].emailMasked).toBeTruthy();
      expect(outcome.byEmail.candidates[0].emailMasked).not.toContain("merchant-shop");
      expect(outcome.after.candidates[0].isMerchant).toBe(true);
      expect(outcome.tooShortError).toMatch(/voucher_merchant_query_too_short/);
      expect(outcome.wildcardError).toMatch(/voucher_merchant_query_too_short/);
    });

    it("增刪都寫稽核（同一個交易）；重複加入、重複移除不多記", async () => {
      const outcome = await asService(async tx => {
        await addIdentity(tx, ids.other, "merchant-sub-other");
        const added = await setMerchant(tx, ids.other, true);
        const addedAgain = await setMerchant(tx, ids.other, true);
        const listed = await merchants(tx);
        const removed = await setMerchant(tx, ids.other, false);
        const removedAgain = await setMerchant(tx, ids.other, false);
        return { added, addedAgain, listed, removed, removedAgain, rows: await auditRows(tx, "voucher_merchant.%") };
      });
      expect(outcome.added.changed).toBe(true);
      expect(outcome.added.merchants.map(row => row.profileId)).toEqual([ids.other]);
      expect(outcome.addedAgain.changed).toBe(false);
      expect(outcome.listed.merchants[0]).toMatchObject({ profileId: ids.other, name: "測試會友 0002" });
      expect(outcome.removed).toMatchObject({ changed: true, merchants: [] });
      expect(outcome.removedAgain.changed).toBe(false);
      expect(outcome.rows.map(row => row.action)).toEqual(["voucher_merchant.add", "voucher_merchant.remove"]);
      outcome.rows.forEach(row => expect(row).toMatchObject({ result: "ok", actor_id: ids.admin, actor_role: "admin", source: "nlc-data", target_user_id: ids.other }));
      expect(outcome.rows[0].changes).toEqual({ merchant: { before: false, after: true } });
      expect(outcome.rows[1].changes).toEqual({ merchant: { before: true, after: false } });
    });
  });
});

// ── #673 計畫統計名冊彙總：新 RPC 和舊前端算法逐人逐欄比對 ──────────────────────────
// 同一份資料走兩條路：舊的 get_plan_stats_roster＋前端算法，新的 get_plan_stats_roster_summary。
// 比對資料層的每個欄位（連續天數、補讀天數不經畫面的「有沒有讀」閘門）、組員總覽每一列、
// 組織統計樹、兩份 CSV。有差異時訊息會寫出情境、人、欄位、兩邊的值。
describe("計畫統計名冊彙總和舊算法逐人一致（get_plan_stats_roster_summary，#673）", () => {
  const GLOBAL_PLAN = "71000000-0000-4000-8000-000000000001";
  const OTHER_GLOBAL_PLAN = "71000000-0000-4000-8000-000000000002";
  const PLAN_NAME = "十月速讀";
  const ORG_STRUCTURE = {
    regions: ["大區一", "大區二"],
    zones: { 大區一: ["牧區一", "牧區二"], 大區二: ["牧區三"] },
    groups: { 牧區一: ["小組一", "小組二"], 牧區二: ["小組三"], 牧區三: ["小組四"] }
  };
  const ACTOR = "72000000-0000-4000-8000-000000000000";
  // 別名展開：全域計畫的 id、預設代號、名稱都算同一個計畫（getPlanFilterAliases）
  const GLOBAL_PLANS = [{ id: GLOBAL_PLAN, presetKey: "十月-preset", name: PLAN_NAME, books: ["利未記"] }];
  let memberRoleId;
  let app;

  const pad = (value, length) => String(value).padStart(length, "0");
  const taipei = (date, time = "12:00:00") => `${date}T${time}+08:00`;
  const addDays = (date, days) => {
    const value = new Date(`${date}T00:00:00Z`);
    value.setUTCDate(value.getUTCDate() + days);
    return value.toISOString().slice(0, 10);
  };

  function mulberry32(seed) {
    let a = seed;
    return () => {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  // 一份情境資料。id 是固定的（失敗可重現），打卡 id 由亂數決定，順序跟插入順序無關。
  function createFixture(seed = 1) {
    const rng = mulberry32(seed);
    const randomUuid = () => {
      const hex = n => Array.from({ length: n }, () => Math.floor(rng() * 16).toString(16)).join("");
      return `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`;
    };
    const fixture = { rng, profiles: [], plans: [], logs: [], randomUuid };
    fixture.person = (name, { region = "大區一", zone = "牧區一", group = "小組一" } = {}) => {
      const id = `72000000-0000-4000-8000-${pad(fixture.profiles.length + 1, 12)}`;
      fixture.profiles.push({ id, name, region, zone, group });
      return id;
    };
    // n：想要的 id 順序（一個人多筆報名時，「第一筆」看的就是 id）
    fixture.enroll = (userId, { books = ["利未記"], round = 1, handled = false, global = GLOBAL_PLAN, preset = null, name = PLAN_NAME, personal = false, n = null } = {}) => {
      const id = `73000000-0000-4000-8000-${pad(n ?? fixture.plans.length + 1, 12)}`;
      fixture.plans.push({ id, userId, books, round, handled, global, preset, name, personal });
      return id;
    };
    fixture.read = (userId, planId, book, chapter, at, round = 1) => {
      fixture.logs.push({ id: randomUuid(), userId, planId, book, chapter, at, round });
    };
    return fixture;
  }

  async function insertFixture(tx, fixture) {
    for (const person of fixture.profiles) {
      await tx.query(
        `INSERT INTO public.profiles (id, name, role_id, great_region, pastoral_zone, small_group, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, TRUE)`,
        [person.id, person.name, memberRoleId, person.region, person.zone, person.group]
      );
    }
    for (const plan of fixture.plans) {
      await tx.query(
        `INSERT INTO public.reading_plans (id, user_id, global_plan_id, name, start_date, end_date, target_books, preset_key, current_round, upgrade_prompt_handled, is_personal)
         VALUES ($1, $2, $3, $4, '2026-10-01', '2026-12-31', $5::text[], $6, $7, $8, $9)`,
        [plan.id, plan.userId, plan.personal ? null : plan.global, plan.name, plan.books, plan.personal ? null : plan.preset, plan.round, plan.handled, plan.personal]
      );
    }
    if (fixture.logs.length) {
      await tx.query(
        `INSERT INTO public.reading_logs (id, user_id, plan_id, book, chapter, round, read_at)
         SELECT (row ->> 'id')::uuid, (row ->> 'userId')::uuid, (row ->> 'planId')::uuid, row ->> 'book',
                (row ->> 'chapter')::integer, (row ->> 'round')::integer, (row ->> 'at')::timestamptz
         FROM jsonb_array_elements($1::jsonb) AS row`,
        [JSON.stringify(fixture.logs)]
      );
    }
  }

  // 寫入都先關掉 trigger（階段開放時間那些），外部的計畫列也不用真的存在。測試結束 rollback。
  async function inRosterTx(fn) {
    let result;
    let failure;
    try {
      await db.transaction(async tx => {
        await tx.exec(`SET LOCAL session_replication_role = replica`);
        try {
          result = await fn(tx);
        } catch (error) {
          failure = error;
        }
        await tx.rollback();
      });
    } catch (error) {
      if (!failure && !/rollback|aborted/i.test(String(error?.message))) throw error;
    }
    if (failure) throw failure;
    return result;
  }

  // 假的 nlc-data：參數一律走真的 args builder，SQL 在 PGlite 用 service_role 跑。
  function createClient(tx, { summary = true, visibleIds = null, calls = [] } = {}) {
    const run = async (sql, params) => {
      await tx.exec(`SAVEPOINT roster_rpc; SET LOCAL ROLE service_role`);
      try {
        const { rows: [{ result }] } = await tx.query(sql, params);
        await tx.exec(`RESET ROLE; RELEASE SAVEPOINT roster_rpc`);
        return { data: result, error: null };
      } catch (error) {
        await tx.exec(`ROLLBACK TO SAVEPOINT roster_rpc; RESET ROLE`);
        return { data: null, error: { message: String(error?.message) } };
      }
    };
    return {
      rpc: async (name, args) => {
        calls.push(name);
        if (name === PLAN_STATS_ROSTER_SUMMARY_RPC) {
          if (!summary) return { data: null, error: { code: "PGRST202", message: `Could not find the function public.${name}` } };
          const built = buildPlanStatsRosterSummaryArgs(JSON.parse(JSON.stringify(args)), visibleIds, ACTOR);
          return run(
            `SELECT public.get_plan_stats_roster_summary($1::text[], $2, $3, $4::date, $5::jsonb, $6, $7::uuid[], $8) AS result`,
            [built.p_plan_aliases, built.p_pastoral_zone, built.p_timezone, built.p_start_date,
              built.p_schedule === null ? null : JSON.stringify(built.p_schedule),
              built.p_whole_church, built.p_visible_ids, built.p_actor_id]
          );
        }
        if (name === "get_plan_stats_roster") {
          const built = buildPlanStatsRosterArgs(args, visibleIds, ACTOR);
          return run(
            `SELECT public.get_plan_stats_roster($1::text[], $2, $3::date, $4, $5::uuid[], $6) AS result`,
            [built.p_plan_aliases, built.p_pastoral_zone, built.p_note_date, built.p_whole_church, built.p_visible_ids, built.p_actor_id]
          );
        }
        return { data: null, error: { message: `unexpected rpc ${name}` } };
      }
    };
  }

  const show = value => (value === undefined ? "undefined" : JSON.stringify(value));

  function diffRosterRuns(label, legacy, summary, statsPlan) {
    const diffs = [];
    const usersOf = run => new Map(run.merged.users.map(user => [user.id, user]));
    const oldUsers = usersOf(legacy);
    const newUsers = usersOf(summary);
    for (const id of new Set([...oldUsers.keys(), ...newUsers.keys()])) {
      const before = oldUsers.get(id);
      const after = newUsers.get(id);
      const who = `${label}／${(before || after).name}（${id}）`;
      if (!before || !after) {
        diffs.push(`${who}：名單不同，舊=${Boolean(before)} 新=${Boolean(after)}`);
        continue;
      }
      for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
        // 靈修全文沒有任何畫面在讀（#673 不再回傳）；roster_stats 下面另外比
        if (field === "today_devotional" || field === "roster_stats") continue;
        if (show(before[field]) !== show(after[field])) diffs.push(`${who}.${field}：舊=${show(before[field])} 新=${show(after[field])}`);
      }
      const logs = legacy.merged.logsByUserId.get(id) || [];
      const oldStreak = computePlanScopedStreak(logs, { preFiltered: true });
      if (oldStreak !== after.roster_stats?.streak) diffs.push(`${who}.最高連續：舊=${oldStreak} 新=${show(after.roster_stats?.streak)}`);
      if (statsPlan) {
        const oldMakeup = countLateCompletedDays(statsPlan.days, statsPlan.startDate, buildRound1ReadDateMap(logs));
        if (oldMakeup !== after.roster_stats?.makeup) diffs.push(`${who}.補讀天數：舊=${oldMakeup} 新=${show(after.roster_stats?.makeup)}`);
      }
    }
    if (legacy.rows && summary.rows) {
      const rowKey = row => row.id;
      const oldRows = new Map(legacy.rows.map(row => [rowKey(row), row]));
      summary.rows.forEach((row, index) => {
        const before = oldRows.get(rowKey(row));
        if (legacy.rows[index]?.id !== row.id) diffs.push(`${label}／組員總覽第 ${index + 1} 列順序：舊=${legacy.rows[index]?.name} 新=${row.name}`);
        for (const field of Object.keys(row)) {
          if (show(before?.[field]) !== show(row[field])) diffs.push(`${label}／組員總覽 ${row.name}.${field}：舊=${show(before?.[field])} 新=${show(row[field])}`);
        }
      });
      if (legacy.rows.length !== summary.rows.length) diffs.push(`${label}／組員總覽人數：舊=${legacy.rows.length} 新=${summary.rows.length}`);
      if (legacy.participantsCsv !== summary.participantsCsv) diffs.push(`${label}／組員總覽 CSV 不同\n舊：\n${legacy.participantsCsv}\n新：\n${summary.participantsCsv}`);
      if (legacy.orgTree !== summary.orgTree) diffs.push(`${label}／組織統計樹不同`);
      if (legacy.zoneCsv !== summary.zoneCsv) diffs.push(`${label}／牧區 CSV 不同\n舊：\n${legacy.zoneCsv}\n新：\n${summary.zoneCsv}`);
    }
    return diffs;
  }

  async function withTimezone(timezone, fn) {
    const previous = process.env.TZ;
    process.env.TZ = timezone;
    try {
      return await fn();
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  }

  // 同一份資料跑兩條路。回傳差異清單（空的才對）＋兩邊的結果給呼叫端再驗。
  async function compareRoster(tx, label, { statsPlan, filter = GLOBAL_PLAN, timezone = "Asia/Taipei", visibleIds = null, pastoralZone = "", globalPlans = GLOBAL_PLANS }) {
    return withTimezone(timezone, async () => {
      const options = { filter, statsPlan, globalPlans, orgStructure: ORG_STRUCTURE, pastoralZone };
      const oldCalls = [];
      const legacy = await app.render({ ...options, client: createClient(tx, { summary: false, visibleIds, calls: oldCalls }) });
      const newCalls = [];
      const summary = await app.render({ ...options, client: createClient(tx, { summary: true, visibleIds, calls: newCalls }) });
      // 確認兩條路真的是兩條路：舊路有逐筆打卡；新路只呼叫新 RPC、沒有逐筆打卡
      expect(oldCalls).toContain("get_plan_stats_roster");
      expect(new Set(newCalls)).toEqual(new Set([PLAN_STATS_ROSTER_SUMMARY_RPC]));
      expect(summary.merged.logsByUserId.size).toBe(0);
      // 畫面真的畫出來了，比對才有意義
      if (statsPlan && !pastoralZone) {
        expect(summary.rows.length).toBe(summary.merged.users.length);
        expect(summary.participantsCsv).toContain(summary.rows[0]?.name ?? "人數");
        expect(summary.orgTree).toContain("總閱讀章數");
        expect(summary.zoneCsv).toContain("牧區一");
      }
      return { diffs: diffRosterRuns(`${label}［${timezone}］`, legacy, summary, statsPlan), legacy, summary };
    });
  }

  const dayOf = (...chapters) => ({ chapters: chapters.map(([book, chapter]) => ({ book, chapter })) });
  const lev = n => ["利未記", n];
  // 第 2、5 天是休息日（比對尺上沒有章節）
  const BASE_DAYS = [
    dayOf(lev(1), lev(2)), dayOf(lev(3)), dayOf(), dayOf(lev(4), lev(5)), dayOf(lev(6)), dayOf(),
    dayOf(lev(7), lev(8), lev(9)), dayOf(lev(10)), dayOf(lev(11)), dayOf(lev(12))
  ];
  const makeStatsPlan = (days = BASE_DAYS, overrides = {}) => ({
    id: "stats-plan", globalPlanId: GLOBAL_PLAN, presetKey: null, name: "統計的計畫",
    startDate: "2026-10-01", endDate: "2026-10-10", days, ...overrides
  });

  // 每個情境 build(f) 建資料，回傳 compareRoster 的選項；至少要有一個人才有比到東西。
  const SCENARIOS = {
    遲到加入: f => {
      const late = f.person("晚加入");
      const plan = f.enroll(late);
      // 第五天才開始，前面全部當天補完
      [1, 2, 3, 4, 5, 6].forEach(chapter => f.read(late, plan, "利未記", chapter, taipei("2026-10-05")));
      const onTime = f.person("準時");
      const planB = f.enroll(onTime);
      f.read(onTime, planB, "利未記", 1, taipei("2026-10-01"));
      f.read(onTime, planB, "利未記", 2, taipei("2026-10-01"));
      f.read(onTime, planB, "利未記", 3, taipei("2026-10-02"));
      return {};
    },
    補讀: f => {
      const u = f.person("補讀的人");
      const plan = f.enroll(u);
      // 第 0 天兩章：一章當天、一章隔兩天 → 補讀；第 1 天沒讀完整 → 不算；第 3 天當天完成 → 不算
      f.read(u, plan, "利未記", 1, taipei("2026-10-01"));
      f.read(u, plan, "利未記", 2, taipei("2026-10-03"));
      f.read(u, plan, "利未記", 4, taipei("2026-10-04"));
      f.read(u, plan, "利未記", 5, taipei("2026-10-04"));
      f.read(u, plan, "利未記", 7, taipei("2026-10-09"));
      // 第 6 天只讀了 2/3 章：不算補讀
      f.read(u, plan, "利未記", 8, taipei("2026-10-09"));
      // 提早讀不算補讀
      f.read(u, plan, "利未記", 12, taipei("2026-10-02"));
      return {};
    },
    休息日: f => {
      const u = f.person("跨休息日");
      const plan = f.enroll(u);
      // 休息日也有打卡：連續天數算、補讀天數不受影響
      ["2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04"].forEach((date, index) => f.read(u, plan, "利未記", index + 1, taipei(date)));
      return { statsPlan: makeStatsPlan([dayOf(), dayOf(lev(1)), dayOf(), dayOf(lev(2), lev(3)), dayOf()]) };
    },
    多遍: f => {
      const confirmed = f.person("第二遍已確認");
      const a = f.enroll(confirmed, { round: 2, handled: true });
      for (let chapter = 1; chapter <= 27; chapter += 1) f.read(confirmed, a, "利未記", chapter, taipei("2026-10-02"));
      f.read(confirmed, a, "利未記", 1, taipei("2026-10-08"), 2);
      f.read(confirmed, a, "利未記", 2, taipei("2026-10-09"), 2);
      const unconfirmed = f.person("存第二遍但沒確認也沒紀錄");
      const b = f.enroll(unconfirmed, { round: 2, handled: false });
      f.read(unconfirmed, b, "利未記", 1, taipei("2026-10-01"));
      const advanced = f.person("存第三遍有第三遍紀錄");
      const c = f.enroll(advanced, { round: 3, handled: false });
      f.read(advanced, c, "利未記", 1, taipei("2026-10-01"), 3);
      f.read(advanced, c, "利未記", 2, taipei("2026-10-02"), 2);
      const stuck = f.person("存第三遍只有第二遍紀錄");
      const d = f.enroll(stuck, { round: 3, handled: false });
      f.read(stuck, d, "利未記", 1, taipei("2026-10-01"), 2);
      // 只有第二遍紀錄：第一遍日期沒有，補讀應該是 0
      const onlySecond = f.person("只有第二遍紀錄");
      const e = f.enroll(onlySecond, { round: 2, handled: true });
      f.read(onlySecond, e, "利未記", 1, taipei("2026-10-09"), 2);
      f.read(onlySecond, e, "利未記", 2, taipei("2026-10-09"), 2);
      const finished = f.person("第一遍剛好讀完");
      const g = f.enroll(finished);
      for (let chapter = 1; chapter <= 27; chapter += 1) f.read(finished, g, "利未記", chapter, taipei("2026-10-03"));
      return {};
    },
    沒報名: f => {
      f.person("完全沒報名");
      const other = f.person("只報別的計畫");
      const otherPlan = f.enroll(other, { global: OTHER_GLOBAL_PLAN, name: "別的計畫" });
      f.read(other, otherPlan, "利未記", 1, taipei("2026-10-01"));
      const noLogs = f.person("有報名沒打卡");
      f.enroll(noLogs);
      return {};
    },
    退出後重加: f => {
      // 退出＝報名列刪掉、打卡跟著 CASCADE 刪掉（這裡不插入舊資料）；重加是新的一列，只剩新打卡
      const u = f.person("退出又回來");
      const plan = f.enroll(u, { n: 900 });
      f.read(u, plan, "利未記", 1, taipei("2026-10-08"));
      f.read(u, plan, "利未記", 2, taipei("2026-10-09"));
      return {};
    },
    同一人多筆報名: f => {
      // 別名同時對到兩筆：章數只算 id 第一筆；連續天數、補讀天數看兩筆全部，同章後面的 plan 蓋前面的
      const u = f.person("兩筆報名");
      const first = f.enroll(u, { n: 10, global: null, preset: "十月-preset", books: ["利未記"] });
      const second = f.enroll(u, { n: 20, global: GLOBAL_PLAN, books: ["利未記"] });
      f.read(u, first, "利未記", 1, taipei("2026-10-01"));
      f.read(u, first, "利未記", 2, taipei("2026-10-01"));
      f.read(u, second, "利未記", 1, taipei("2026-10-05"));
      f.read(u, second, "利未記", 3, taipei("2026-10-02"));
      f.read(u, second, "利未記", 4, taipei("2026-10-03"));
      // 反過來：全域計畫那筆 id 比較小
      const v = f.person("兩筆報名（反序）");
      const low = f.enroll(v, { n: 30, global: GLOBAL_PLAN, books: ["利未記"] });
      const high = f.enroll(v, { n: 40, global: null, preset: "十月-preset", books: ["民數記"], round: 2, handled: true });
      f.read(v, low, "利未記", 1, taipei("2026-10-05"));
      f.read(v, high, "利未記", 1, taipei("2026-10-01"));
      f.read(v, high, "利未記", 2, taipei("2026-10-01"));
      f.read(v, high, "民數記", 1, taipei("2026-10-09"));
      return {};
    },
    自訂計畫與個人計畫: f => {
      // 同名的個人計畫不能混進來；統計對象也可以是不是教會活動的一般計畫（用名稱當別名）
      const u = f.person("有個人計畫");
      const plan = f.enroll(u, { global: null, preset: "custom-key", name: "自訂讀經" });
      const personal = f.enroll(u, { personal: true, name: "自訂讀經" });
      f.read(u, plan, "利未記", 1, taipei("2026-10-02"));
      f.read(u, personal, "利未記", 2, taipei("2026-10-03"));
      f.read(u, personal, "利未記", 3, taipei("2026-10-04"));
      return { filter: "custom-key", statsPlan: makeStatsPlan(BASE_DAYS, { globalPlanId: null, presetKey: "custom-key", name: "自訂讀經" }) };
    },
    書卷範圍外的打卡: f => {
      // 計畫外的書卷不算章數、也不算最後打卡，但連續天數和補讀的日期照舊算得到（舊算法就是這樣）
      const u = f.person("讀到別卷");
      const plan = f.enroll(u, { books: ["利未記"] });
      f.read(u, plan, "利未記", 1, taipei("2026-10-01"));
      f.read(u, plan, "民數記", 1, taipei("2026-10-02"));
      f.read(u, plan, "民數記", 2, taipei("2026-10-03"));
      const outOnly = f.person("全部讀到別卷");
      const planB = f.enroll(outOnly, { books: ["利未記"] });
      f.read(outOnly, planB, "民數記", 1, taipei("2026-10-02"));
      // 舊的半卷寫法：書卷名稱對不上「詩篇」，全部被濾掉，總章數也是 0
      const half = f.person("半卷寫法");
      const planC = f.enroll(half, { books: ["詩篇 1-110"] });
      f.read(half, planC, "詩篇", 1, taipei("2026-10-01"));
      const blank = f.person("書卷只有空字串");
      const planD = f.enroll(blank, { books: [""] });
      f.read(blank, planD, "民數記", 1, taipei("2026-10-01"));
      return { statsPlan: makeStatsPlan([dayOf(lev(1), ["民數記", 1]), dayOf(["民數記", 2])]) };
    },
    報名沒有書卷清單: f => {
      // target_books 空的要退回 state.globalPlans 的 books：伺服器算不出來，只有這種人回逐筆
      const u = f.person("沒有書卷清單");
      const plan = f.enroll(u, { books: [] });
      f.read(u, plan, "利未記", 1, taipei("2026-10-01"));
      f.read(u, plan, "民數記", 1, taipei("2026-10-02"));
      const none = f.person("沒有書卷清單也沒打卡");
      f.enroll(none, { books: [] });
      const normal = f.person("正常的人");
      const planB = f.enroll(normal);
      f.read(normal, planB, "利未記", 1, taipei("2026-10-01"));
      return {};
    },
    同一毫秒與微秒: f => {
      const u = f.person("同毫秒");
      const plan = f.enroll(u);
      f.read(u, plan, "利未記", 1, "2026-10-01T03:00:00.123456+00:00");
      f.read(u, plan, "利未記", 2, "2026-10-01T03:00:00.123999+00:00");
      f.read(u, plan, "利未記", 3, "2026-10-01T03:00:00.123001+00:00");
      f.read(u, plan, "利未記", 4, "2026-10-01T02:59:59.999999+00:00");
      const v = f.person("同一批打卡");
      const planB = f.enroll(v);
      f.read(v, planB, "利未記", 1, "2026-10-02T03:00:00.5+00:00");
      f.read(v, planB, "利未記", 2, "2026-10-02T03:00:00.5+00:00");
      return {};
    },
    進度四捨五入: f => {
      // 7 / 40 × 100 用浮點數算會落在 17.5 附近；總數用出埃及記 40 章
      const u = f.person("七章");
      const plan = f.enroll(u, { books: ["出埃及記"] });
      for (let chapter = 1; chapter <= 7; chapter += 1) f.read(u, plan, "出埃及記", chapter, taipei("2026-10-02"));
      const v = f.person("一章");
      const planB = f.enroll(v, { books: ["詩篇"] });
      f.read(v, planB, "詩篇", 1, taipei("2026-10-02"));
      const w = f.person("三十三章");
      const planC = f.enroll(w, { books: ["出埃及記", "利未記"] });
      for (let chapter = 1; chapter <= 33; chapter += 1) f.read(w, planC, "出埃及記", (chapter % 40) + 1, taipei("2026-10-02"));
      return {};
    }
  };

  beforeAll(async () => {
    memberRoleId = (await db.query(`SELECT id FROM public.role_definitions WHERE code = 'member'`)).rows[0].id;
    app = createRosterApp({ bibleBooks: BIBLE_BOOK_CHAPTERS });
  });

  afterAll(() => {
    app?.close();
  });

  for (const [name, build] of Object.entries(SCENARIOS)) {
    it(`情境：${name}`, async () => {
      const diffs = await inRosterTx(async tx => {
        const fixture = createFixture();
        const options = build(fixture);
        await insertFixture(tx, fixture);
        const { diffs: found, summary } = await compareRoster(tx, name, { statsPlan: makeStatsPlan(), ...options });
        return { found, people: summary.merged.users.length, enrolled: fixture.plans.length };
      });
      expect(diffs.found).toEqual([]);
      expect(diffs.people).toBeGreaterThan(0);
    }, 60_000);
  }

  it("情境：跨時區邊界（台北午夜前後、看的人在其他時區）", async () => {
    const found = await inRosterTx(async tx => {
      const f = createFixture();
      const u = f.person("午夜前後");
      const plan = f.enroll(u);
      // UTC 15:59:59／16:00:00＝台北的當天最後一秒／隔天第一秒
      f.read(u, plan, "利未記", 1, "2026-09-30T15:59:59+00:00");
      f.read(u, plan, "利未記", 2, "2026-09-30T16:00:00+00:00");
      f.read(u, plan, "利未記", 3, "2026-10-01T15:59:59+00:00");
      f.read(u, plan, "利未記", 4, "2026-10-02T16:00:00+00:00");
      f.read(u, plan, "利未記", 5, "2026-10-03T23:30:00+00:00");
      f.read(u, plan, "利未記", 6, "2026-10-05T00:30:00+00:00");
      // 紐約 11/1 日光節約結束那一天（一天 25 小時），前後都有打卡
      const dst = f.person("跨日光節約");
      const planB = f.enroll(dst);
      ["2026-10-31T12:00:00Z", "2026-11-01T12:00:00Z", "2026-11-02T12:00:00Z"].forEach((at, index) => f.read(dst, planB, "利未記", index + 1, at));
      await insertFixture(tx, f);
      const all = [];
      for (const timezone of ["Asia/Taipei", "UTC", "America/New_York", "Asia/Kolkata", "Pacific/Auckland"]) {
        all.push(...(await compareRoster(tx, "跨時區", { statsPlan: makeStatsPlan(), timezone })).diffs);
      }
      return all;
    });
    expect(found).toEqual([]);
  }, 120_000);

  it("情境：教會原始日程（真的活動定義鋪出來的比對尺）", async () => {
    const found = await inRosterTx(async tx => {
      const definition = getChurchCampaignStageDefinition(1);
      const days = buildChurchCampaignDays(definition, BIBLE_BOOK_CHAPTERS, []);
      const startDate = definition.startDate;
      const f = createFixture(7);
      const books = [...new Set(days.flatMap(day => day.chapters.map(chapter => chapter.book)))];
      for (const [index, lag] of [0, 1, 3, 10].entries()) {
        const u = f.person(`落後 ${lag} 天`);
        const plan = f.enroll(u, { books });
        days.slice(0, 30).forEach((day, dayIndex) => {
          day.chapters.forEach(chapter => f.read(u, plan, chapter.book, chapter.chapter, taipei(addDays(startDate, dayIndex + lag), `0${index}:30:00`)));
        });
      }
      await insertFixture(tx, f);
      return (await compareRoster(tx, "教會原始日程", {
        statsPlan: makeStatsPlan(days, { startDate, endDate: definition.endDate })
      })).diffs;
    });
    expect(found).toEqual([]);
  }, 120_000);

  it("情境：限定牧區（首頁的同牧區路徑）和沒有計畫篩選", async () => {
    const found = await inRosterTx(async tx => {
      const f = createFixture();
      const a = f.person("牧區一的人", { zone: "牧區一" });
      const b = f.person("牧區二的人", { zone: "牧區二", group: "小組三" });
      const none = f.person("牧區一沒報名", { zone: "牧區一" });
      f.enroll(none, { global: OTHER_GLOBAL_PLAN, name: "別的計畫", n: 1 });
      const planA = f.enroll(a, { n: 2 });
      const planA2 = f.enroll(a, { global: OTHER_GLOBAL_PLAN, name: "別的計畫", books: ["民數記"], n: 3 });
      const planB = f.enroll(b, { n: 4 });
      f.read(a, planA, "利未記", 1, taipei("2026-10-01"));
      f.read(a, planA2, "民數記", 1, taipei("2026-10-02"));
      // 沒有計畫篩選時兩筆報名的同一章要去重、留最早的時間
      f.read(a, planA2, "利未記", 1, taipei("2026-09-20"));
      f.read(b, planB, "利未記", 1, taipei("2026-10-01"));
      f.read(b, planB, "利未記", 2, taipei("2026-10-02"), 2);
      f.profiles.push({ id: ACTOR, name: "沒有計畫的人", region: "大區一", zone: "牧區一", group: "小組一" });
      await insertFixture(tx, f);
      return [
        ...(await compareRoster(tx, "限定牧區", { statsPlan: null, pastoralZone: "牧區一" })).diffs,
        ...(await compareRoster(tx, "沒有計畫篩選", { statsPlan: null, filter: null })).diffs,
        ...(await compareRoster(tx, "沒有計畫篩選＋牧區", { statsPlan: null, filter: null, pastoralZone: "牧區二" })).diffs
      ];
    });
    expect(found).toEqual([]);
  }, 60_000);

  it("情境：管理範圍（不是全教會時只算可見名單裡的人）", async () => {
    const found = await inRosterTx(async tx => {
      const f = createFixture();
      const inside = f.person("範圍內");
      const outside = f.person("範圍外");
      const planA = f.enroll(inside);
      const planB = f.enroll(outside);
      f.read(inside, planA, "利未記", 1, taipei("2026-10-03"));
      f.read(outside, planB, "利未記", 1, taipei("2026-10-03"));
      await insertFixture(tx, f);
      const { diffs, summary } = await compareRoster(tx, "管理範圍", { statsPlan: makeStatsPlan(), visibleIds: [inside] });
      expect(summary.merged.users.map(user => user.id)).toEqual([inside]);
      return diffs;
    });
    expect(found).toEqual([]);
  }, 60_000);

  // 亂數資料：每個種子一份資料、一個時區，各種邊界混在一起。
  const RANDOM_TIMEZONES = ["Asia/Taipei", "America/New_York", "UTC", "Asia/Kolkata", "Pacific/Auckland", "Asia/Taipei"];
  function buildRandomFixture(seed) {
    const f = createFixture(seed);
    const { rng } = f;
    const pick = list => list[Math.floor(rng() * list.length)];
    const int = (min, max) => min + Math.floor(rng() * (max - min + 1));
    const days = Array.from({ length: int(10, 30) }, () => {
      if (rng() < 0.15) return dayOf();
      return dayOf(...Array.from({ length: int(1, 3) }, () => [pick(["利未記", "民數記"]), int(1, 20)]));
    });
    const randomMoment = () => {
      const date = addDays("2026-09-28", int(0, 40));
      const roll = rng();
      if (roll < 0.25) return taipei(date, "00:00:00"); // 台北午夜
      if (roll < 0.4) return taipei(date, "23:59:59.999");
      if (roll < 0.5) return `${date}T00:00:00+00:00`; // UTC 午夜
      if (roll < 0.6) return `${date}T03:00:00.${pad(int(0, 999999), 6)}+00:00`; // 微秒、同毫秒
      return taipei(date, `${pad(int(0, 23), 2)}:${pad(int(0, 59), 2)}:${pad(int(0, 59), 2)}`);
    };
    const count = int(20, 40);
    for (let index = 0; index < count; index += 1) {
      const region = pick(["大區一", "大區二"]);
      const zone = region === "大區一" ? pick(["牧區一", "牧區二"]) : "牧區三";
      const group = rng() < 0.1 ? "" : pick(["小組一", "小組二", "小組三", "小組四"]);
      const user = f.person(`人${index}`, { region, zone, group });
      if (rng() < 0.1) continue; // 沒報名
      const planSeed = rng();
      const books = planSeed < 0.6 ? ["利未記", "民數記"]
        : planSeed < 0.75 ? ["利未記"]
          : planSeed < 0.85 ? []
            : planSeed < 0.95 ? ["利未記", "民數記", "詩篇 1-110"] : [""];
      // 這個人的報名 id 順序打亂：「第一筆」不一定是全域計畫那筆
      const slots = [0, 1, 2, 3].map(slot => ({ slot, order: rng() })).sort((x, y) => x.order - y.order).map(({ slot }) => 1000 + index * 10 + slot);
      const enrollments = [f.enroll(user, { books, round: int(1, 3), handled: rng() < 0.4, n: slots[0] })];
      if (rng() < 0.2) enrollments.push(f.enroll(user, { global: null, preset: "十月-preset", n: slots[1], books: ["利未記"], round: int(1, 2) }));
      if (rng() < 0.15) enrollments.push(f.enroll(user, { personal: true, name: PLAN_NAME, n: slots[2] }));
      if (rng() < 0.2) enrollments.push(f.enroll(user, { global: OTHER_GLOBAL_PLAN, name: "別的計畫", n: slots[3] }));
      for (const planId of enrollments) {
        if (rng() < 0.1) continue;
        const seen = new Set();
        const logCount = int(0, 40);
        for (let n = 0; n < logCount; n += 1) {
          const book = pick(["利未記", "利未記", "民數記", "申命記"]);
          const chapter = int(1, 20);
          const round = pick([1, 1, 1, 2, 3]);
          const key = `${book}_${chapter}_${round}`;
          if (seen.has(key)) continue;
          seen.add(key);
          f.read(user, planId, book, chapter, randomMoment(), round);
        }
      }
    }
    return { f, days };
  }

  for (const [index, timezone] of RANDOM_TIMEZONES.entries()) {
    const seed = 6730 + index;
    it(`亂數資料：種子 ${seed}（${timezone}）`, async () => {
      const result = await inRosterTx(async tx => {
        const { f, days } = buildRandomFixture(seed);
        await insertFixture(tx, f);
        const { diffs, summary } = await compareRoster(tx, `亂數 ${seed}`, {
          statsPlan: makeStatsPlan(days),
          timezone
        });
        return { diffs, people: summary.merged.users.length, logs: f.logs.length };
      });
      expect(result.diffs).toEqual([]);
      expect(result.people).toBeGreaterThan(5);
      expect(result.logs).toBeGreaterThan(50);
    }, 60_000);
  }

  it("同一份報名不可能有重複的 (書卷, 章, 遍)：彙總直接照這個資料庫約束數章數", async () => {
    await inRosterTx(async tx => {
      const f = createFixture();
      const u = f.person("重複");
      const plan = f.enroll(u);
      f.read(u, plan, "利未記", 1, taipei("2026-10-01"));
      f.read(u, plan, "利未記", 1, taipei("2026-10-02"));
      await expect(insertFixture(tx, f)).rejects.toThrow(/reading_logs_unique/);
    });
  });

  describe("權限與範圍", () => {
    const SIGNATURE = "public.get_plan_stats_roster_summary(text[], text, text, date, jsonb, boolean, uuid[], uuid)";
    const callWith = (tx, wholeChurch, visibleIds, actor = ACTOR, timezone = "Asia/Taipei") => tx.query(
      `SELECT public.get_plan_stats_roster_summary($1::text[], NULL, $2, '2026-10-01', '[]'::jsonb, $3, $4::uuid[], $5) AS result`,
      [[GLOBAL_PLAN], timezone, wholeChurch, visibleIds, actor]
    );

    it("不是全教會、可見名單是空的或 NULL、沒有呼叫者 → 什麼都不回（fail closed）", async () => {
      const people = await inRosterTx(async tx => {
        const f = createFixture();
        const u = f.person("某人");
        const plan = f.enroll(u);
        f.read(u, plan, "利未記", 1, taipei("2026-10-01"));
        await insertFixture(tx, f);
        await tx.exec(`SET LOCAL ROLE service_role`);
        const results = [];
        for (const [wholeChurch, visibleIds, actor] of [[false, [], ACTOR], [false, null, ACTOR], [null, null, ACTOR], [true, null, null]]) {
          const { rows: [{ result }] } = await callWith(tx, wholeChurch, visibleIds, actor);
          results.push(result.people.length, result.plans.length);
        }
        const { rows: [{ result: allowed }] } = await callWith(tx, true, null);
        return { results, allowed: allowed.people.length };
      });
      expect(people.results).toEqual(new Array(8).fill(0));
      expect(people.allowed).toBe(1);
    });

    it("沒帶時區回 NULL（前端退回舊路徑），不是算出錯的日期", async () => {
      const result = await inRosterTx(async tx => {
        await tx.exec(`SET LOCAL ROLE service_role`);
        return (await callWith(tx, true, null, ACTOR, null)).rows[0].result;
      });
      expect(result).toBeNull();
    });

    it("只有 service_role 能呼叫；是 SECURITY DEFINER，search_path 是空的", async () => {
      const { rows: [row] } = await db.query(
        `SELECT p.prosecdef, p.proconfig,
                has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
                has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
                has_function_privilege('service_role', p.oid, 'EXECUTE') AS service
         FROM pg_proc p WHERE p.oid = $1::regprocedure`,
        [SIGNATURE]
      );
      expect(row).toMatchObject({ prosecdef: true, anon: false, authenticated: false, service: true });
      expect(row.proconfig.join(",")).toMatch(/search_path=("")?/);
      await expect(as("authenticated", { sub: ids.adminAuth }, tx => callWith(tx, true, null)))
        .rejects.toThrow(/permission denied/);
    });
  });

  // 驗收：合成 800 人 × 250 章。PGlite 只看相對差距，不代表正式站的絕對耗時。
  it("回應大小：800 人 × 250 章，彙總在舊的 1/10 以下", async () => {
    const measured = await inRosterTx(async tx => {
      const chapters = [];
      for (const book of BIBLE_BOOK_CHAPTERS) {
        for (let chapter = 1; chapter <= book.chapters && chapters.length < 250; chapter += 1) chapters.push([book.name, chapter]);
      }
      const books = [...new Set(chapters.map(([book]) => book))];
      await tx.query(
        `INSERT INTO public.profiles (id, name, role_id, great_region, pastoral_zone, small_group, is_active)
         SELECT ('74000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, '會友' || n, $1, '大區一', '牧區' || (n % 20), '小組' || (n % 80), TRUE
         FROM generate_series(1, 800) AS n`,
        [memberRoleId]
      );
      await tx.query(
        `INSERT INTO public.reading_plans (id, user_id, global_plan_id, name, start_date, end_date, target_books)
         SELECT ('75000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, ('74000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
                $1, $2, '2026-10-01', '2026-12-31', $3::text[]
         FROM generate_series(1, 800) AS n`,
        [GLOBAL_PLAN, PLAN_NAME, books]
      );
      await tx.query(
        `INSERT INTO public.reading_logs (user_id, plan_id, book, chapter, round, read_at)
         SELECT ('74000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, ('75000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
                entry ->> 0, (entry ->> 1)::integer, 1,
                '2026-10-01 08:00:00+08'::timestamptz + (ordinality * interval '6 hours') + (n * interval '1 second') + interval '123 milliseconds'
         FROM generate_series(1, 800) AS n
         CROSS JOIN jsonb_array_elements($1::jsonb) WITH ORDINALITY AS item(entry, ordinality)`,
        [JSON.stringify(chapters)]
      );
      const schedule = chapters.map(([book, chapter], index) => [Math.floor(index / 3), book, chapter]);
      await tx.exec(`SET LOCAL ROLE service_role`);
      const timed = async (sql, params) => {
        const started = Date.now();
        const { rows: [{ bytes }] } = await tx.query(sql, params);
        return { bytes: Number(bytes), ms: Date.now() - started };
      };
      const before = await timed(
        `SELECT octet_length(public.get_plan_stats_roster($1::text[], NULL, '2026-11-05', TRUE, NULL, $2)::text) AS bytes`,
        [[GLOBAL_PLAN], ACTOR]
      );
      const after = await timed(
        `SELECT octet_length(public.get_plan_stats_roster_summary($1::text[], NULL, 'Asia/Taipei', '2026-10-01', $2::jsonb, TRUE, NULL, $3)::text) AS bytes`,
        [[GLOBAL_PLAN], JSON.stringify(schedule), ACTOR]
      );
      return { before, after };
    });
    console.info(`#673 size: old ${measured.before.bytes} bytes, ${measured.before.ms} ms; new ${measured.after.bytes} bytes, ${measured.after.ms} ms; ratio 1/${(measured.before.bytes / measured.after.bytes).toFixed(1)}`);
    expect(measured.after.bytes).toBeLessThan(measured.before.bytes / 10);
  }, 240_000);
});

describe("回報狀態與結案流程（#683）", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const daysAgo = n => new Date(Date.now() - n * DAY).toISOString();

  // 先用 superuser 種資料，再切回 service_role（admin-api、排程實際用的角色）
  const seeded = fn => asService(async tx => {
    await tx.exec("RESET ROLE");
    const beService = () => tx.exec("SET LOCAL ROLE service_role");
    return fn(tx, beService);
  });

  const addReport = async (tx, { status = "pending", createdAt = daysAgo(1), lastMessageAt = null, closedAt = null, closeReason = null } = {}) => {
    const { rows: [row] } = await tx.query(
      `INSERT INTO public.issue_reports (user_id, category, description, status, created_at, last_message_at, closed_at, close_reason)
       VALUES ($1, 'bug', '測試回報', $2, $3::timestamptz, $4::timestamptz, $5::timestamptz, $6) RETURNING id`,
      [ids.member, status, createdAt, lastMessageAt, closedAt, closeReason]
    );
    return row.id;
  };
  const addMessage = async (tx, reportId, { role = "member", body = "訊息", internal = false, attachment = null, createdAt = null } = {}) => {
    const { rows: [row] } = await tx.query(
      `INSERT INTO public.issue_report_messages (report_id, author_role, author_id, body, is_internal_note, attachment_path, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, now())) RETURNING id`,
      [reportId, role, role === "admin" ? ids.admin : ids.member, body, internal, attachment, createdAt]
    );
    return row.id;
  };
  const report = async (tx, id) => (await tx.query(
    `SELECT status, closed_at, close_reason, last_message_at FROM public.issue_reports WHERE id = $1`, [id]
  )).rows[0];
  const messages = async (tx, id) => (await tx.query(
    `SELECT author_role, author_id, body, is_internal_note FROM public.issue_report_messages WHERE report_id = $1 ORDER BY created_at, id`, [id]
  )).rows;
  const post = async (tx, id, { body = "回覆", internal = false, attachment = false } = {}) => (await tx.query(
    `SELECT public.admin_api_report_post($1, 'admin', $2, $3, $4, $5, 'req-683') AS result`,
    [ids.admin, id, body, internal, attachment]
  )).rows[0].result;
  const close = async (tx, id, reason, body) => (await tx.query(
    `SELECT public.admin_api_report_close($1, 'admin', $2, $3, $4, 'req-683') AS result`,
    [ids.admin, id, reason, body]
  )).rows[0].result;
  const setStatus = async (tx, id, status) => (await tx.query(
    `SELECT public.admin_api_report_set_status($1, 'admin', $2, $3, 'req-683') AS result`,
    [ids.admin, id, status]
  )).rows[0].result;
  const list = async (tx, status, cursor = {}, limit = 30) => (await tx.query(
    `SELECT public.admin_api_report_list($1, FALSE, $2::timestamptz, $3::uuid, $4) AS result`,
    [status, cursor.at ?? null, cursor.id ?? null, limit]
  )).rows[0].result;

  describe("自動轉換", () => {
    it("管理者公開回覆後變成等會友；內部備註不變", async () => {
      await seeded(async (tx, beService) => {
        const id = await addReport(tx);
        await beService();
        await post(tx, id, { internal: true });
        expect((await report(tx, id)).status).toBe("pending");
        await post(tx, id);
        expect((await report(tx, id)).status).toBe("waiting_member");
      });
    });

    it("附截圖的回覆要上傳成功才轉換；上傳失敗清掉佔位列後仍是待回覆", async () => {
      await seeded(async (tx, beService) => {
        const id = await addReport(tx);
        await beService();
        const failed = await post(tx, id, { body: "", attachment: true });
        expect((await report(tx, id)).status).toBe("pending");
        await tx.query(`SELECT public.admin_api_report_drop_attachment($1, 'admin', $2, FALSE, NULL)`, [ids.admin, failed.id]);
        expect((await report(tx, id)).status).toBe("pending");

        const uploaded = await post(tx, id, { body: "", attachment: true });
        await tx.query(
          `SELECT public.admin_api_report_set_attachment($1, $2, 'image/webp', 100, 10, 10)`,
          [uploaded.id, `${id}/${uploaded.id}.webp`]
        );
        expect((await report(tx, id)).status).toBe("waiting_member");
      });
    });

    it("會友在等會友或已結案的回報留言會回到待回覆，並清掉結案資訊", async () => {
      await seeded(async tx => {
        const waiting = await addReport(tx, { status: "waiting_member" });
        await addMessage(tx, waiting);
        expect((await report(tx, waiting)).status).toBe("pending");

        const closed = await addReport(tx, { status: "resolved", closedAt: daysAgo(1), closeReason: "fixed" });
        await addMessage(tx, closed);
        expect(await report(tx, closed)).toMatchObject({ status: "pending", closed_at: null, close_reason: null });
      });
    });

    it("等開發不因任何一方留言改變；管理者回覆已結案的回報也不會打開", async () => {
      await seeded(async (tx, beService) => {
        const dev = await addReport(tx, { status: "processing" });
        await addMessage(tx, dev);
        await addMessage(tx, dev, { role: "admin" });
        expect((await report(tx, dev)).status).toBe("processing");

        const closed = await addReport(tx, { status: "resolved", closedAt: daysAgo(1), closeReason: "fixed" });
        await beService();
        await post(tx, closed);
        expect((await report(tx, closed)).status).toBe("resolved");
      });
    });
  });

  describe("結案", () => {
    it("依原因決定狀態，並在同一個交易留下給會友的訊息與稽核", async () => {
      await seeded(async (tx, beService) => {
        const fixed = await addReport(tx);
        const noted = await addReport(tx);
        await beService();
        const result = await close(tx, fixed, "fixed", "已修好");
        expect(result).toMatchObject({ id: fixed, status: "resolved", close_reason: "fixed" });
        expect(result.closed_at).toBeTruthy();
        expect(await messages(tx, fixed)).toEqual([
          { author_role: "admin", author_id: ids.admin, body: "已修好", is_internal_note: false }
        ]);
        expect((await close(tx, noted, "suggestion_noted", "已記錄")).status).toBe("ignored");

        await tx.exec("RESET ROLE");
        const { rows: [audit] } = await tx.query(
          `SELECT changes, target_id FROM audit.admin_events WHERE action = 'report.close' AND target_id = $1`, [fixed]
        );
        expect(audit.changes).toMatchObject({
          status: { before: "pending", after: "resolved" },
          close_reason: { before: null, after: "fixed" }
        });
      });
    });

    it("沒有原因、沒有訊息、重複結案都會被擋下，資料不變", async () => {
      await seeded(async (tx, beService) => {
        const id = await addReport(tx);
        const done = await addReport(tx, { status: "resolved", closedAt: daysAgo(1), closeReason: "fixed" });
        await beService();
        for (const [target, reason, body, code] of [
          [id, null, "訊息", "invalid_close_reason"],
          [id, "no_response", "訊息", "invalid_close_reason"],
          [id, "fixed", "   ", "empty_message"],
          [id, "fixed", "字".repeat(501), "body_too_long"],
          [done, "fixed", "訊息", "already_closed"]
        ]) {
          await tx.exec("SAVEPOINT attempt");
          await expect(close(tx, target, reason, body), code).rejects.toThrow(code);
          await tx.exec("ROLLBACK TO SAVEPOINT attempt");
        }
        expect((await report(tx, id)).status).toBe("pending");
        expect(await messages(tx, id)).toEqual([]);
        expect(await close(tx, "99999999-9999-4999-8999-999999999999", "fixed", "訊息")).toBeNull();
      });
    });

    it("不能只改狀態就結案；重新打開會清掉結案資訊", async () => {
      await seeded(async (tx, beService) => {
        const id = await addReport(tx);
        const closed = await addReport(tx, { status: "ignored", closedAt: daysAgo(1), closeReason: "other" });
        await beService();
        for (const status of ["resolved", "ignored"]) {
          await tx.exec("SAVEPOINT attempt");
          await expect(setStatus(tx, id, status)).rejects.toThrow("close_requires_reason");
          await tx.exec("ROLLBACK TO SAVEPOINT attempt");
        }
        expect((await setStatus(tx, id, "processing")).status).toBe("processing");
        expect((await setStatus(tx, id, "waiting_member")).status).toBe("waiting_member");
        expect((await setStatus(tx, closed, "pending")).status).toBe("pending");
        expect(await report(tx, closed)).toMatchObject({ status: "pending", closed_at: null, close_reason: null });
      });
    });

    it("App 泡泡走的 issue_admin_close 規則相同，只有管理員能用", async () => {
      await seeded(async (tx, beService) => {
        const id = await addReport(tx);
        await beService();
        const legacyClose = (actor, reason, body) => tx.query(
          `SELECT public.issue_admin_close($1, $2, $3, $4) AS result`, [id, reason, body, actor]
        );
        await tx.exec("SAVEPOINT attempt");
        await expect(legacyClose(ids.member, "fixed", "訊息")).rejects.toThrow("forbidden");
        await tx.exec("ROLLBACK TO SAVEPOINT attempt");
        await expect(legacyClose(ids.admin, null, "訊息")).rejects.toThrow("invalid_close_reason");
        await tx.exec("ROLLBACK TO SAVEPOINT attempt");
        const { rows: [{ result }] } = await legacyClose(ids.admin, "answered", "已回答");
        expect(result).toMatchObject({ status: "resolved", close_reason: "answered" });
        await tx.exec("SAVEPOINT attempt");
        await expect(tx.query(`SELECT public.issue_admin_set_status($1, 'ignored', $2)`, [id, ids.admin])).rejects.toThrow("close_requires_reason");
      });
    });

    it("新函式 anon、authenticated 都不能直接執行", async () => {
      const { rows: [row] } = await db.query(`
        SELECT bool_or(has_function_privilege('anon', p.oid, 'EXECUTE')) AS anon,
               bool_or(has_function_privilege('authenticated', p.oid, 'EXECUTE')) AS authenticated
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname IN (
          '_issue_close_report', 'admin_api_report_close', 'issue_admin_close', 'issue_report_digest_counts',
          'invoke_issue_report_digest', 'issue_threads_autoclose', '_issue_touch_report_on_message', 'issue_admin_set_status')`);
      expect(row).toEqual({ anon: false, authenticated: false });
    });
  });

  describe("自動結案", () => {
    it("只結案超過 14 天的等會友，並留下訊息；會友回覆就重新打開", async () => {
      await seeded(async (tx, beService) => {
        const stale = await addReport(tx, { status: "waiting_member", createdAt: daysAgo(30), lastMessageAt: daysAgo(15) });
        const fresh = await addReport(tx, { status: "waiting_member", createdAt: daysAgo(30), lastMessageAt: daysAgo(13) });
        const dev = await addReport(tx, { status: "processing", createdAt: daysAgo(30), lastMessageAt: daysAgo(15) });
        const todo = await addReport(tx, { status: "pending", createdAt: daysAgo(30), lastMessageAt: daysAgo(15) });
        await beService();
        const { rows: [{ closed }] } = await tx.query(`SELECT public.issue_threads_autoclose() AS closed`);
        expect(closed).toBe(1);

        const closedRow = await report(tx, stale);
        expect(closedRow).toMatchObject({ status: "ignored", close_reason: "no_response" });
        expect(closedRow.closed_at).toBeTruthy();
        const [notice] = await messages(tx, stale);
        expect(notice).toMatchObject({ author_role: "admin", author_id: null, is_internal_note: false });
        expect(notice.body).toContain("超過 14 天");
        expect((await report(tx, fresh)).status).toBe("waiting_member");
        expect((await report(tx, dev)).status).toBe("processing");
        expect((await report(tx, todo)).status).toBe("pending");

        await tx.exec("RESET ROLE");
        await addMessage(tx, stale);
        expect(await report(tx, stale)).toMatchObject({ status: "pending", closed_at: null, close_reason: null });
      });
    });
  });

  describe("會友重開後免留言再結案（#733）", () => {
    const reopenedAt = async (tx, id) => (await tx.query(
      `SELECT reopened_at FROM public.issue_reports WHERE id = $1`, [id]
    )).rows[0].reopened_at;

    it("會友回覆已結案的回報才記重開時間；等會友回覆不算", async () => {
      await seeded(async tx => {
        const closed = await addReport(tx, { status: "resolved", closedAt: daysAgo(1), closeReason: "fixed" });
        const waiting = await addReport(tx, { status: "waiting_member" });
        await addMessage(tx, closed, { body: "謝謝" });
        await addMessage(tx, waiting);
        expect(await reopenedAt(tx, closed)).toBeTruthy();
        expect(await reopenedAt(tx, waiting)).toBeNull();
      });
    });

    it("重開過的回報可以不留言結案：不新增訊息，稽核記 0 字", async () => {
      await seeded(async (tx, beService) => {
        const id = await addReport(tx, { status: "resolved", closedAt: daysAgo(1), closeReason: "answered" });
        await addMessage(tx, id, { body: "感謝😊" });
        const before = await messages(tx, id);
        await beService();
        const result = await close(tx, id, "answered", "   ");
        expect(result).toMatchObject({ id, status: "resolved", close_reason: "answered" });
        expect(await messages(tx, id)).toEqual(before);

        await tx.exec("RESET ROLE");
        const { rows: [audit] } = await tx.query(
          `SELECT detail FROM audit.admin_events WHERE action = 'report.close' AND target_id = $1`, [id]
        );
        expect(audit.detail).toMatchObject({ message_id: null, body_chars: 0 });
      });
    });

    it("沒結案過的回報仍一定要留言；App 泡泡的結案規則相同", async () => {
      await seeded(async (tx, beService) => {
        const fresh = await addReport(tx, { status: "waiting_member" });
        await addMessage(tx, fresh);
        const reopened = await addReport(tx, { status: "ignored", closedAt: daysAgo(1), closeReason: "other" });
        await addMessage(tx, reopened, { body: "好，謝謝你🙏" });
        await beService();
        await tx.exec("SAVEPOINT attempt");
        await expect(close(tx, fresh, "fixed", "")).rejects.toThrow("empty_message");
        await tx.exec("ROLLBACK TO SAVEPOINT attempt");
        const { rows: [{ result }] } = await tx.query(
          `SELECT public.issue_admin_close($1, 'answered', NULL, $2) AS result`, [reopened, ids.admin]
        );
        expect(result).toMatchObject({ status: "resolved", close_reason: "answered" });
        expect((await messages(tx, reopened)).map(m => m.body)).toEqual(["好，謝謝你🙏"]);
      });
    });

    it("回報串會帶重開時間給兩邊的畫面", async () => {
      await seeded(async (tx, beService) => {
        const id = await addReport(tx, { status: "resolved", closedAt: daysAgo(1), closeReason: "fixed" });
        await addMessage(tx, id, { body: "謝謝" });
        await beService();
        const { rows: [{ result: app }] } = await tx.query(
          `SELECT public.issue_thread_get($1, $2, FALSE) AS result`, [id, ids.admin]
        );
        expect(app.report.reopenedAt).toBeTruthy();
        const { rows: [{ result: console }] } = await tx.query(
          `SELECT public.admin_api_report_thread($1, 'admin', $2, FALSE) AS result`, [ids.admin, id]
        );
        expect(console.report.reopened_at).toBeTruthy();
      });
    });
  });

  describe("結案後會友按「解決了」（#734）", () => {
    const thank = (tx, id, actor = ids.member) => tx.query(
      `SELECT public.issue_thread_thank($1, $2) AS result`, [id, actor]
    ).then(({ rows: [row] }) => row.result);
    const thankedAt = async (tx, id) => (await tx.query(
      `SELECT member_thanked_at FROM public.issue_reports WHERE id = $1`, [id]
    )).rows[0].member_thanked_at;

    it("已結案的回報按了不重開、不新增訊息、不算管理者未讀；重按沿用第一次", async () => {
      await seeded(async (tx, beService) => {
        const closedAt = daysAgo(1);
        const id = await addReport(tx, { status: "resolved", closedAt, closeReason: "fixed" });
        await addMessage(tx, id, { role: "admin", body: "已修好", createdAt: closedAt });
        await tx.query(`UPDATE public.issue_reports SET admin_last_read_at = now() WHERE id = $1`, [id]);
        await beService();
        const first = await thank(tx, id);
        expect(first.thankedAt).toBeTruthy();
        expect(await report(tx, id)).toMatchObject({ status: "resolved", close_reason: "fixed" });
        expect((await messages(tx, id)).map(m => m.body)).toEqual(["已修好"]);
        expect((await thank(tx, id)).thankedAt).toBe(first.thankedAt);

        const { rows: [{ result: unread }] } = await tx.query(
          `SELECT public.issue_thread_unread_summary($1) AS result`, [ids.admin]
        );
        expect(unread.total).toBe(0);

        const { rows: [{ result: thread }] } = await tx.query(
          `SELECT public.issue_thread_get($1, $2, FALSE) AS result`, [id, ids.member]
        );
        expect(thread.report.thankedAt).toBe(first.thankedAt);
        const { rows: [{ result: console }] } = await tx.query(
          `SELECT public.admin_api_report_thread($1, 'admin', $2, FALSE) AS result`, [ids.admin, id]
        );
        expect(console.report.thanked_at).toBeTruthy();
      });
    });

    it("重開後再結案，可以再按一次", async () => {
      await seeded(async (tx, beService) => {
        // 同一個交易裡 now() 不會變，所以第一次道謝直接種在結案之後的過去時間
        const id = await addReport(tx, { status: "resolved", closedAt: daysAgo(3), closeReason: "fixed" });
        const first = daysAgo(2);
        await tx.query(`UPDATE public.issue_reports SET member_thanked_at = $2::timestamptz WHERE id = $1`, [id, first]);
        await addMessage(tx, id, { body: "又壞了" });
        await beService();
        await close(tx, id, "fixed", "再修一次");
        const second = (await thank(tx, id)).thankedAt;
        expect(new Date(second).getTime()).toBeGreaterThan(new Date(first).getTime());
      });
    });

    it("沒結案、別人的回報、找不到都擋下", async () => {
      await seeded(async (tx, beService) => {
        const open = await addReport(tx, { status: "waiting_member" });
        const closed = await addReport(tx, { status: "resolved", closedAt: daysAgo(1), closeReason: "fixed" });
        await beService();
        for (const [target, actor, code] of [
          [open, ids.member, "not_closed"],
          [closed, ids.other, "forbidden"],
          [closed, ids.admin, "forbidden"],
          ["99999999-9999-4999-8999-999999999999", ids.member, "report_not_found"]
        ]) {
          await tx.exec("SAVEPOINT attempt");
          await expect(thank(tx, target, actor), code).rejects.toThrow(code);
          await tx.exec("ROLLBACK TO SAVEPOINT attempt");
        }
        expect(await thankedAt(tx, open)).toBeNull();
        expect(await thankedAt(tx, closed)).toBeNull();
      });
    });

    it("anon、authenticated 都不能直接執行", async () => {
      const { rows: [row] } = await db.query(`
        SELECT bool_or(has_function_privilege('anon', p.oid, 'EXECUTE')) AS anon,
               bool_or(has_function_privilege('authenticated', p.oid, 'EXECUTE')) AS authenticated
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = 'issue_thread_thank'`);
      expect(row).toEqual({ anon: false, authenticated: false });
    });
  });

  describe("收件匣與數字", () => {
    it("待回覆從等最久的排起，翻頁不漏不重複", async () => {
      await seeded(async (tx, beService) => {
        const created = [];
        for (const days of [3, 9, 6, 12, 1]) created.push({ id: await addReport(tx, { createdAt: daysAgo(days) }), days });
        await beService();
        const seen = [];
        let cursor = {};
        for (let i = 0; i < 10; i++) {
          const page = await list(tx, "pending", cursor, 2);
          seen.push(...page.items.map(item => item.id));
          if (!page.next_cursor) break;
          cursor = page.next_cursor;
        }
        expect(seen).toEqual([...created].sort((a, b) => b.days - a.days).map(item => item.id));
      });
    });

    it("等開發也由舊到新；全部維持由新到舊", async () => {
      await seeded(async (tx, beService) => {
        const oldDev = await addReport(tx, { status: "processing", createdAt: daysAgo(9) });
        const newDev = await addReport(tx, { status: "processing", createdAt: daysAgo(2) });
        await beService();
        expect((await list(tx, "processing")).items.map(item => item.id)).toEqual([oldDev, newDev]);
        const all = (await list(tx, null)).items.map(item => item.id);
        expect(all.indexOf(newDev)).toBeLessThan(all.indexOf(oldDev));
      });
    });

    it("已結案篩選含兩種狀態與原因；筆數分開算；舊的 open 仍可用", async () => {
      await seeded(async (tx, beService) => {
        await addReport(tx);
        const waiting = await addReport(tx, { status: "waiting_member" });
        const resolved = await addReport(tx, { status: "resolved", closedAt: daysAgo(1), closeReason: "fixed" });
        const ignored = await addReport(tx, { status: "ignored", closedAt: daysAgo(1), closeReason: "other" });
        await beService();
        const closedPage = await list(tx, "closed");
        expect(closedPage.items.map(item => item.id).sort()).toEqual([resolved, ignored].sort());
        expect(closedPage.items.find(item => item.id === resolved).close_reason).toBe("fixed");
        expect(closedPage.counts).toMatchObject({ all: 4, open: 2, pending: 1, waiting_member: 1, processing: 0, closed: 2, resolved: 1, ignored: 1 });
        expect((await list(tx, "open")).items.map(item => item.id)).toContain(waiting);
        const { rows: [{ result }] } = await tx.query(
          `SELECT public.admin_api_report_export($1, 'admin', 'closed', 'req-683') AS result`, [ids.admin]
        );
        expect(result.total).toBe(2);
      });
    });

    it("首頁只算待回覆，等待時間看最後一則公開訊息", async () => {
      await seeded(async (tx, beService) => {
        const oldestAt = daysAgo(5);
        await addReport(tx, { createdAt: daysAgo(20), lastMessageAt: oldestAt });
        await addReport(tx, { createdAt: daysAgo(2) });
        await addReport(tx, { status: "waiting_member", createdAt: daysAgo(40) });
        await addReport(tx, { status: "processing", createdAt: daysAgo(30) });
        await beService();
        const { rows: [{ result }] } = await tx.query(
          `SELECT public.admin_api_home_counts($1, NULL) AS result`, [ids.admin]
        );
        expect(result.reports).toMatchObject({ pending: 2, processing: 1, unread: 0 });
        expect(Date.parse(result.reports.oldest_pending_at)).toBe(Date.parse(oldestAt));
      });
    });

    it("每日摘要的數字：新回報、待回覆、最久、有新訊息、等開發", async () => {
      await seeded(async (tx, beService) => {
        const oldestAt = daysAgo(8);
        await addReport(tx, { createdAt: daysAgo(30), lastMessageAt: oldestAt });
        const fresh = await addReport(tx, { createdAt: new Date(Date.now() - 3600_000).toISOString() });
        await addReport(tx, { status: "processing", createdAt: daysAgo(10) });
        await addMessage(tx, fresh);
        await beService();
        const { rows: [{ result }] } = await tx.query(`SELECT public.issue_report_digest_counts() AS result`);
        expect(result).toMatchObject({ new_24h: 1, pending: 2, processing: 1, unread: 1 });
        expect(Date.parse(result.oldest_pending_at)).toBe(Date.parse(oldestAt));
        expect(JSON.stringify(result)).not.toContain("測試");
      });
    });

    it("每日摘要排在台北時間 08:00", async () => {
      const { rows: [job] } = await db.query(`SELECT schedule, command FROM cron.job WHERE jobname = 'issue-report-daily-digest'`);
      expect(job).toEqual({ schedule: "0 0 * * *", command: "SELECT public.invoke_issue_report_digest();" });
    });
  });
});

describe("人區名單不綁計畫（admin_api_directory_list，#694）", () => {
  const list = () => asService(async tx => {
    const { rows: [{ result }] } = await tx.query(`SELECT public.admin_api_directory_list($1) AS result`, [ids.admin]);
    return result;
  });

  it("有進行中的計畫也不自己挑：不回計畫清單、每列不帶計畫參與", async () => {
    const result = await list();
    expect(Object.keys(result).sort()).toEqual(["all_count", "items", "next_cursor", "total"]);
    expect(result.items.map(item => item.id).sort()).toEqual([ids.admin, ids.member, ids.other].sort());
    for (const item of result.items) {
      expect(item).not.toHaveProperty("joined");
      expect(item).not.toHaveProperty("teams");
    }
  });

  it("client 不能直接呼叫（只給 service_role）", async () => {
    await expect(as("authenticated", { sub: ids.adminAuth }, tx => tx.query(
      `SELECT public.admin_api_directory_list($1)`, [ids.admin]
    ))).rejects.toThrow(/permission denied/);
  });
});

describe("雲柱每週匯出到試算表（lightning_quiz_week_sheet_export，#729）", () => {
  const question = (tx, riseDate, start, { status = "published", end = "13:00" } = {}) => tx.query(
    `INSERT INTO public.lightning_quiz_questions (rise_date, rise_time_start, rise_time_end, question_type, payload, answer_key, status)
     VALUES ($1, $2, $3, 'single', $4::jsonb, '0'::jsonb, $5) RETURNING id`,
    [riseDate, start, end, JSON.stringify({ prompt: "題目", options: ["甲", "乙"] }), status]
  ).then(result => result.rows[0].id);
  const attempt = (tx, questionId, userId, { ms = null, correct = null, done = true } = {}) => tx.query(
    `INSERT INTO public.lightning_quiz_attempts (question_id, user_id, completed_at, elapsed_ms, response, is_correct)
     VALUES ($1, $2, CASE WHEN $5 THEN now() END, $3, '0'::jsonb, $4)`,
    [questionId, userId, ms, correct, done]
  );
  const exportWeek = async (tx, weekStart) =>
    (await tx.query(`SELECT public.lightning_quiz_week_sheet_export($1::date) AS result`, [weekStart])).rows[0].result;

  it("當週每一題的名單（答對→答錯→未完成）、同一天第幾題，以及週彙總", async () => {
    const result = await asService(async tx => {
      const mon = await question(tx, "2026-11-23", "07:00");
      const wedLate = await question(tx, "2026-11-25", "12:00");
      const wedEarly = await question(tx, "2026-11-25", "11:00");
      await question(tx, "2026-11-27", "07:00", { status: "draft" });
      const nextWeek = await question(tx, "2026-11-30", "07:00");
      await attempt(tx, mon, ids.member, { ms: 4000, correct: true });
      await attempt(tx, mon, ids.other, { ms: 2000, correct: false });
      await attempt(tx, mon, ids.admin, { done: false });
      await attempt(tx, wedEarly, ids.other, { ms: 3000, correct: true });
      await attempt(tx, wedLate, ids.member, { ms: 1500, correct: true });
      await attempt(tx, nextWeek, ids.admin, { ms: 1000, correct: true });
      // 週中任何一天都對到同一週
      return exportWeek(tx, "2026-11-26");
    });

    expect(result.weekStart).toBe("2026-11-23");
    expect(result.weekEnd).toBe("2026-11-29");
    expect(result.questions.map(q => [q.riseDate, q.riseTimeStart, q.questionNumber, q.questionCount, q.ended])).toEqual([
      ["2026-11-23", "07:00", 1, 1, true],
      ["2026-11-25", "11:00", 1, 2, true],
      ["2026-11-25", "12:00", 2, 2, true]
    ]);
    expect(result.questions[0].attempts.map(a => [a.userId, a.status, a.elapsedMs])).toEqual([
      [ids.member, "correct", 4000],
      [ids.other, "wrong", 2000],
      [ids.admin, "in_progress", null]
    ]);
    expect(result.questions[0].attempts[0]).toMatchObject({
      name: "測試會友 0001", greatRegion: "大區 A", pastoralZone: "牧區 A-1", smallGroup: "小組 A-1-1"
    });
    // 週彙總只算已送出、這週已排程的題目
    expect(result.members.map(m => [m.userId, m.answered, m.correct, m.correctElapsedMs])).toEqual([
      [ids.member, 2, 2, 5500],
      [ids.other, 2, 1, 3000]
    ]);
  });

  it("沒有題目的週回空陣列；沒給日期就取台北時間這週", async () => {
    const { empty, current } = await asService(async tx => ({
      empty: await exportWeek(tx, "2020-01-01"),
      current: (await tx.query(`SELECT public.lightning_quiz_week_sheet_export() AS r,
        date_trunc('week', (now() AT TIME ZONE 'Asia/Taipei')::date)::date::text AS monday`)).rows[0]
    }));
    expect(empty).toEqual({
      weekStart: "2019-12-30", weekEnd: "2020-01-05", questions: [], members: [],
      plan: { count: 0, participants: 0, answered: 0, correct: 0 }
    });
    expect(current.r.weekStart).toBe(current.monday);
  });

  it("右上角統計只算全教會計畫的報名者：梯次會友、未完成都不算（#729 2026-11-29 定案）", async () => {
    const result = await asService(async tx => {
      const register = (planId, userIds) => tx.query(
        `INSERT INTO public.reading_plans (user_id, global_plan_id, name, start_date, end_date, target_books)
         SELECT person, gp.id, gp.name, gp.start_date, gp.end_date, gp.target_books
         FROM public.global_plans AS gp, unnest($2::uuid[]) AS person WHERE gp.id = $1`,
        [planId, userIds]
      );
      // ids.plan（9/1～12/31）是全教會計畫；另開一個大區梯次（source_plan_id）給 admin
      const { rows: [{ id: cohort }] } = await tx.query(
        `INSERT INTO public.global_plans (name, start_date, end_date, target_books, source_plan_id)
         VALUES ('梯次', '2026-11-01', '2026-11-30', ARRAY['LEV'], $1) RETURNING id`, [ids.plan]
      );
      await register(ids.plan, [ids.member, ids.other]);
      await register(cohort, [ids.admin]);
      const mon = await question(tx, "2026-11-23", "07:00");
      await attempt(tx, mon, ids.member, { ms: 4000, correct: true });
      await attempt(tx, mon, ids.other, { done: false });
      await attempt(tx, mon, ids.admin, { ms: 1000, correct: true });
      const wed = await question(tx, "2026-11-25", "07:00");
      await attempt(tx, wed, ids.other, { ms: 2000, correct: false });
      return exportWeek(tx, "2026-11-23");
    });
    expect(result.questions.map(q => [q.riseDate, q.planCount, q.planSubmitted, q.planCorrect])).toEqual([
      ["2026-11-23", 2, 1, 1],
      ["2026-11-25", 2, 1, 0]
    ]);
    // 名單照樣列出梯次會友與未完成
    expect(result.questions[0].attempts).toHaveLength(3);
    expect(result.plan).toEqual({ count: 2, participants: 2, answered: 2, correct: 1 });
  });

  it("只有 service_role 能讀名單", async () => {
    await expect(as("authenticated", { sub: ids.adminAuth }, tx => exportWeek(tx, "2026-11-23"))).rejects.toThrow(/permission denied/);
    await expect(as("anon", {}, tx => exportWeek(tx, "2026-11-23"))).rejects.toThrow(/permission denied/);
    await expect(as("authenticated", { sub: ids.adminAuth }, tx =>
      tx.query(`SELECT public.invoke_lightning_quiz_sheet_export()`)
    )).rejects.toThrow(/permission denied/);
  });

  it("排程呼叫帶密鑰與指定週，等 60 秒（預設 5 秒等不到 Apps Script 寫完）", async () => {
    const outcome = await asService(async tx => {
      await tx.exec(`SET LOCAL ROLE postgres`);
      await tx.query(`SELECT vault.create_secret('https://localtest123.supabase.co', 'project_url')`);
      await tx.query(`SELECT vault.create_secret('cron-secret', 'lightning_quiz_sheet_export_cron_secret')`);
      await tx.query(`SELECT public.invoke_lightning_quiz_sheet_export('2026-11-23')`);
      const { rows: [request] } = await tx.query(`SELECT url, headers, body FROM net.http_request_queue ORDER BY id DESC LIMIT 1`);
      const { rows: [{ def }] } = await tx.query(
        `SELECT pg_get_functiondef('public.invoke_lightning_quiz_sheet_export(date)'::regprocedure) AS def`
      );
      return { request, def };
    });
    expect(outcome.request.url).toBe("https://localtest123.supabase.co/functions/v1/lightning-quiz-sheet-export");
    expect(outcome.request.headers["x-cron-secret"]).toBe("cron-secret");
    expect(outcome.request.body).toEqual({ weekStart: "2026-11-23" });
    expect(outcome.def).toContain("timeout_milliseconds := 60000");
  });

  it("排在每週五台北時間 21:00", async () => {
    const { rows: [job] } = await db.query(`SELECT schedule, command FROM cron.job WHERE jobname = 'lightning-quiz-sheet-export-weekly'`);
    expect(job).toEqual({ schedule: "0 13 * * 5", command: "SELECT public.invoke_lightning_quiz_sheet_export();" });
  });
});

describe("app_sessions：速讀自己的登入狀態（#736）", () => {
  const hash = (ch) => ch.repeat(64);
  const create = (tx, tokenHash, profileId = ids.member) => tx.query(
    `SELECT * FROM public.app_session_create($1, $2, 'logto-sub-1', 'v1.sealed', '{"profile":{"id":"x"}}'::jsonb, 'UA')`,
    [tokenHash, profileId]
  );

  it("建立後可以查到；閒置 90 天、最長 365 天", async () => {
    const row = await asService(async tx => {
      await create(tx, hash("a"));
      const { rows: [touched] } = await tx.query(`SELECT * FROM public.app_session_touch($1)`, [hash("a")]);
      const { rows: [{ idle_days, abs_days }] } = await tx.query(
        `SELECT round(extract(epoch FROM idle_expires_at - now()) / 86400) AS idle_days,
                round(extract(epoch FROM absolute_expires_at - now()) / 86400) AS abs_days
         FROM public.app_sessions WHERE token_hash = $1`, [hash("a")]
      );
      return { touched, idle_days: Number(idle_days), abs_days: Number(abs_days) };
    });
    expect(row.touched.profile_id).toBe(ids.member);
    expect(row.touched.logto_refresh_token_enc).toBe("v1.sealed");
    expect(row.touched.member_snapshot).toEqual({ profile: { id: "x" } });
    expect(row.idle_days).toBe(90);
    expect(row.abs_days).toBe(365);
  });

  it("過期、撤銷、找不到都查不到；登出回傳保管的 token 並清掉", async () => {
    const out = await asService(async tx => {
      await create(tx, hash("b"));
      await create(tx, hash("c"));
      await tx.query(`UPDATE public.app_sessions SET idle_expires_at = now() - interval '1 second' WHERE token_hash = $1`, [hash("b")]);
      const expired = (await tx.query(`SELECT * FROM public.app_session_touch($1)`, [hash("b")])).rows;
      const { rows: [{ app_session_revoke: sealed }] } = await tx.query(`SELECT public.app_session_revoke($1, 'logout')`, [hash("c")]);
      const afterRevoke = (await tx.query(`SELECT * FROM public.app_session_touch($1)`, [hash("c")])).rows;
      const { rows: [{ app_session_revoke: again }] } = await tx.query(`SELECT public.app_session_revoke($1, 'logout')`, [hash("c")]);
      const { rows: [stored] } = await tx.query(`SELECT logto_refresh_token_enc, revoked_reason FROM public.app_sessions WHERE token_hash = $1`, [hash("c")]);
      const missing = (await tx.query(`SELECT * FROM public.app_session_touch($1)`, [hash("d")])).rows;
      return { expired, sealed, afterRevoke, again, stored, missing };
    });
    expect(out.expired).toEqual([]);
    expect(out.sealed).toBe("v1.sealed");
    expect(out.afterRevoke).toEqual([]);
    expect(out.again).toBeNull();
    expect(out.stored).toEqual({ logto_refresh_token_enc: null, revoked_reason: "logout" });
    expect(out.missing).toEqual([]);
  });

  it("會員資料重查：寫回快照；沒有新 token 時保留原本的", async () => {
    const stored = await asService(async tx => {
      const { rows: [{ id }] } = await create(tx, hash("e"));
      await tx.query(`UPDATE public.app_sessions SET member_checked_at = now() - interval '2 days' WHERE id = $1`, [id]);
      await tx.query(`SELECT public.app_session_update_member($1, '{"profile":{"id":"y"}}'::jsonb, NULL)`, [id]);
      const { rows: [row] } = await tx.query(
        `SELECT member_snapshot, logto_refresh_token_enc, member_checked_at > now() - interval '1 minute' AS fresh FROM public.app_sessions WHERE id = $1`, [id]
      );
      await tx.query(`SELECT public.app_session_drop_logto_token($1)`, [id]);
      const { rows: [dropped] } = await tx.query(`SELECT logto_refresh_token_enc FROM public.app_sessions WHERE id = $1`, [id]);
      return { ...row, dropped: dropped.logto_refresh_token_enc };
    });
    expect(stored).toEqual({ member_snapshot: { profile: { id: "y" } }, logto_refresh_token_enc: "v1.sealed", fresh: true, dropped: null });
  });

  it("帳號停用就撤銷所有 session，也不能再建立", async () => {
    const out = await asService(async tx => {
      await create(tx, hash("f"));
      await tx.exec(`SET LOCAL ROLE postgres`);
      await tx.query(`UPDATE public.profiles SET is_active = false WHERE id = $1`, [ids.member]);
      const { rows: [row] } = await tx.query(`SELECT revoked_reason, logto_refresh_token_enc FROM public.app_sessions WHERE token_hash = $1`, [hash("f")]);
      let createError = null;
      try {
        await create(tx, hash("g"));
      } catch (error) {
        createError = String(error.message);
      }
      return { row, createError };
    });
    expect(out.row).toEqual({ revoked_reason: "profile_inactive", logto_refresh_token_enc: null });
    expect(out.createError).toMatch(/app_session_profile_inactive/);
  });

  it("只有 service_role 碰得到", async () => {
    await expect(as("authenticated", { sub: ids.memberAuth }, tx =>
      tx.query(`SELECT * FROM public.app_session_touch($1)`, [hash("a")])
    )).rejects.toThrow(/permission denied/);
    await expect(as("anon", {}, tx => tx.query(`SELECT * FROM public.app_sessions`))).rejects.toThrow(/permission denied/);
    await expect(as("authenticated", { sub: ids.memberAuth }, tx => tx.query(`SELECT * FROM public.app_sessions`))).rejects.toThrow(/permission denied/);
  });
});

describe("app_login_handoffs：主畫面 App 用 LINE 登入的交接（#787）", () => {
  const hash = (ch) => ch.repeat(64);
  const store = async (tx, { challenge = hash("1"), approve = hash("2"), profileId = ids.member, sub = "logto-sub-1" } = {}) =>
    (await tx.query(
      `SELECT public.app_login_handoff_store($1, $2, $3, $4, 'v1.sealed', '{"profile":{"id":"x"}}'::jsonb) AS ok`,
      [challenge, approve, profileId, sub]
    )).rows[0].ok;
  const get = async (tx, approve = hash("2")) => (await tx.query(`SELECT * FROM public.app_login_handoff_get($1)`, [approve])).rows[0];
  const approve = async (tx, loginId, token = hash("2")) =>
    (await tx.query(`SELECT public.app_login_handoff_approve($1, $2) AS state`, [token, loginId])).rows[0].state;
  const claim = async (tx, challenge = hash("1"), token = hash("9")) =>
    (await tx.query(`SELECT public.app_login_handoff_claim($1, $2, 'iPhone') AS state`, [challenge, token])).rows[0].state;
  const touch = async (tx, token = hash("9")) => (await tx.query(`SELECT * FROM public.app_session_touch($1)`, [token])).rows;
  const set = (tx, sql) => tx.query(`UPDATE public.app_login_handoffs SET ${sql} WHERE challenge_hash = $1`, [hash("1")]);

  it("登入 → 核准 → 領取：按「是」之前沒有 session；領取後暫存的 token 搬走", async () => {
    const out = await asService(async tx => {
      const beforeLogin = await claim(tx);
      await store(tx);
      const row = await get(tx);
      const beforeApprove = [await claim(tx), (await touch(tx)).length];
      const approved = await approve(tx, row.login_id);
      const claimed = await claim(tx);
      const [session] = await touch(tx);
      const { rows: [stored] } = await tx.query(`SELECT logto_refresh_token_enc, session_id FROM public.app_login_handoffs WHERE challenge_hash = $1`, [hash("1")]);
      return { beforeLogin, row, beforeApprove, approved, claimed, session, stored, after: (await get(tx)).state };
    });
    expect(out.beforeLogin).toBe("waiting");
    expect(out.row).toMatchObject({ challenge_hash: hash("1"), state: "pending", member_snapshot: { profile: { id: "x" } } });
    expect(out.row).not.toHaveProperty("logto_refresh_token_enc");
    expect(out.beforeApprove).toEqual(["waiting", 0]);
    expect(out.approved).toBe("approved");
    expect(out.claimed).toBe("signed_in");
    expect(out.session).toMatchObject({ profile_id: ids.member, logto_sub: "logto-sub-1", logto_refresh_token_enc: "v1.sealed" });
    expect(out.stored).toEqual({ logto_refresh_token_enc: null, session_id: out.session.id });
    expect(out.after).toBe("claimed");
  });

  it("換帳號重登會換掉版本：舊分頁按「是」不會核准到新的帳號；核准後不能再換人", async () => {
    const out = await asService(async tx => {
      await store(tx);
      const first = await get(tx);
      await store(tx, { approve: hash("3"), sub: "logto-sub-2" });
      const oldTab = [await approve(tx, first.login_id), await approve(tx, first.login_id, hash("3"))];
      const waiting = await claim(tx);
      const second = await get(tx, hash("3"));
      await approve(tx, second.login_id, hash("3"));
      const replaced = await store(tx, { approve: hash("4"), sub: "logto-sub-3" });
      await claim(tx);
      return { oldTab, waiting, replaced, sub: (await touch(tx))[0].logto_sub };
    });
    expect(out).toEqual({ oldTab: ["none", "none"], waiting: "waiting", replaced: false, sub: "logto-sub-2" });
  });

  it("期限：15 分鐘內要核准、5 分鐘內要領取；重送核准不延長", async () => {
    const out = await asService(async tx => {
      await store(tx);
      const { login_id: id } = await get(tx);
      await set(tx, `approve_expires_at = now() - interval '1 second'`);
      const lateApprove = await approve(tx, id);
      await set(tx, `approve_expires_at = now() + interval '1 minute', approved_at = now() - interval '4 minutes'`);
      const resent = await approve(tx, id);
      const { rows: [{ kept }] } = await tx.query(`SELECT approved_at < now() - interval '3 minutes' AS kept FROM public.app_login_handoffs WHERE challenge_hash = $1`, [hash("1")]);
      await set(tx, `approved_at = now() - interval '6 minutes'`);
      return { lateApprove, resent, kept, lateClaim: await claim(tx), sessions: (await touch(tx)).length };
    });
    expect(out).toEqual({ lateApprove: "expired", resent: "approved", kept: true, lateClaim: "expired", sessions: 0 });
  });

  it("回應沒送到可以重領同一個 session；登出後、超過 10 分鐘、密鑰不同都不行", async () => {
    const out = await asService(async tx => {
      await store(tx);
      await approve(tx, (await get(tx)).login_id);
      const first = await claim(tx);
      const again = await claim(tx);
      const { rows: [{ count }] } = await tx.query(`SELECT count(*)::int AS count FROM public.app_sessions WHERE token_hash = $1`, [hash("9")]);
      const otherToken = await claim(tx, hash("1"), hash("8"));
      await set(tx, `claimed_at = now() - interval '11 minutes'`);
      const late = await claim(tx);
      await set(tx, `claimed_at = now()`);
      await tx.query(`SELECT public.app_session_revoke($1, 'logout')`, [hash("9")]);
      return { first, again, count, otherToken, late, afterLogout: await claim(tx) };
    });
    expect(out).toEqual({ first: "signed_in", again: "signed_in", count: 1, otherToken: "expired", late: "expired", afterLogout: "expired" });
  });

  it("登出時刪掉暫存的登入：途中的領取建不了 session（service_role 直接刪，見 store.mjs cancelHandoff）", async () => {
    const out = await asService(async tx => {
      await store(tx);
      await approve(tx, (await get(tx)).login_id);
      await tx.query(`DELETE FROM public.app_login_handoffs WHERE challenge_hash = $1`, [hash("1")]);
      return { claimed: await claim(tx), sessions: (await touch(tx)).length };
    });
    expect(out).toEqual({ claimed: "waiting", sessions: 0 });
  });

  it("核准後帳號被停用：領不到", async () => {
    const error = await asService(async tx => {
      await store(tx);
      await approve(tx, (await get(tx)).login_id);
      await tx.exec(`SET LOCAL ROLE postgres`);
      await tx.query(`UPDATE public.profiles SET is_active = false WHERE id = $1`, [ids.member]);
      return claim(tx).then(() => null, (err) => String(err.message));
    });
    expect(error).toMatch(/app_session_profile_inactive/);
  });

  it("只有 service_role 碰得到；沒人領的列有排程清掉", async () => {
    await expect(as("authenticated", { sub: ids.memberAuth }, tx => claim(tx))).rejects.toThrow(/permission denied/);
    await expect(as("anon", {}, tx => tx.query(`SELECT * FROM public.app_login_handoffs`))).rejects.toThrow(/permission denied/);
    const { rows: [job] } = await db.query(`SELECT command FROM cron.job WHERE jobname = 'app-login-handoffs-cleanup'`);
    const left = await asService(async tx => {
      await store(tx);
      await set(tx, `created_at = now() - interval '3 hours'`);
      await tx.exec(job.command);
      return (await tx.query(`SELECT 1 FROM public.app_login_handoffs`)).rows.length;
    });
    expect(left).toBe(0);
  });
});

describe("app_login_failures：新登入失敗紀錄（#773）", () => {
  const record = (tx, code) => tx.query(
    `SELECT public.app_login_failure_record($1, 'network', $2, 'ios', true, 'standalone')`, [code, "a".repeat(64)]
  );

  it("兩組各取最近 60 分鐘的 200 筆，並清理 90 天前的紀錄", async () => {
    const asOwner = (fn) => as("postgres", {}, fn);
    const rows = await asOwner(async tx => {
      await tx.exec(`INSERT INTO public.app_login_failures (created_at, code) VALUES
        (now() - interval '61 minutes', 'flow_mismatch'), (now() - interval '91 days', 'flow_expired')`);
      await tx.exec("SET LOCAL ROLE service_role");
      await tx.query(`SELECT public.app_login_failure_record('flow_mismatch', null, null, null, null, null) FROM generate_series(1, 199)`);
      await record(tx, "logto_access_denied");
      await record(tx, "flow_expired");
      await tx.query(`SELECT public.app_login_failure_record('sso_unavailable', null, null, null, null, null) FROM generate_series(1, 201)`);
      return (await tx.query(`SELECT code, count(*)::int AS count FROM public.app_login_failures GROUP BY code ORDER BY code`)).rows;
    });
    expect(rows).toEqual([
      { code: "flow_mismatch", count: 200 },
      { code: "logto_access_denied", count: 1 },
      { code: "sso_unavailable", count: 200 }
    ]);
  });

  it("service_role 能透過 RPC 寫入並查詢診斷欄位", async () => {
    const row = await asService(async tx => {
      await record(tx, "member_sync_unavailable");
      return (await tx.query(`SELECT code, detail, sub_hash, device, in_app_browser, app_mode FROM public.app_login_failures`)).rows[0];
    });
    expect(row).toEqual({
      code: "member_sync_unavailable", detail: "network", sub_hash: "a".repeat(64),
      device: "ios", in_app_browser: true, app_mode: "standalone"
    });
  });

  it.each(["anon", "authenticated"])("%s 無法呼叫寫入 RPC 或讀取診斷表", async (role) => {
    await expect(as(role, {}, tx => record(tx, "sso_unavailable"))).rejects.toThrow(/permission denied/);
    await expect(as(role, {}, tx => tx.query(`SELECT * FROM public.app_login_failures`))).rejects.toThrow(/permission denied/);
  });
});

describe("app_login_attempts：登入診斷（#798）", () => {
  const ID = "44444444-4444-4444-8444-444444444444";
  const PROFILE = "55555555-5555-4555-8555-555555555555";
  const start = (tx, { id = ID, trigger = "button", cookie = false, hash = null, known = false } = {}) => tx.query(
    `SELECT public.app_login_attempt_start($1, $2, 'browser', 'ios', false, $3, $4, $5, false)`, [id, trigger, cookie, hash, known]
  );
  const one = async (tx) => (await tx.query(`SELECT * FROM public.app_login_attempts WHERE id = $1`, [ID])).rows[0];
  const session = (tx, column = "", value = "") => tx.exec(`
    INSERT INTO public.profiles (id, name, role_id) VALUES ('${PROFILE}', '測試', '10000000-0000-4000-8000-000000000001');
    INSERT INTO public.app_sessions (token_hash, profile_id, logto_sub, last_seen_at, idle_expires_at, absolute_expires_at)
      VALUES ('${"a".repeat(64)}', '${PROFILE}', 'sub-798', now() - interval '1 day', now() + interval '1 day', now() + interval '2 days');
    ${column ? `UPDATE ${column === "is_active" ? "public.profiles" : "public.app_sessions"} SET ${column} = ${value} WHERE ${column === "is_active" ? "id" : "profile_id"} = '${PROFILE}';` : ""}`);
  const withCookie = (column, value) => as("postgres", {}, async tx => {
    await session(tx, column, value);
    await tx.exec("SET LOCAL ROLE service_role");
    await start(tx, { cookie: true, hash: "a".repeat(64), known: true });
    const row = await one(tx);
    await tx.exec("RESET ROLE");
    const seen = (await tx.query(`SELECT last_seen_at < now() - interval '23 hours' AS untouched FROM public.app_sessions WHERE profile_id = '${PROFILE}'`)).rows;
    return { row, untouched: seen.every(r => r.untouched) };
  });

  it("有效的登入 cookie 記 valid，而且不更新使用時間", async () => {
    const { row, untouched } = await withCookie();
    expect(row).toMatchObject({ trigger_source: "button", app_mode: "browser", device: "ios", cookie_state: "valid", known_device: true, result: null });
    expect(untouched).toBe(true);
  });

  it.each([
    ["revoked_at", "now()"],
    ["idle_expires_at", "now() - interval '1 minute'"],
    ["absolute_expires_at", "now() - interval '1 minute'"],
    ["is_active", "false"]
  ])("登入已經不能用（%s）記 invalid", async (column, value) => {
    expect((await withCookie(column, value)).row.cookie_state).toBe("invalid");
  });

  it("沒帶是 none、格式不對是 invalid、來源不認得是 unknown；結果以成功為準", async () => {
    await asService(async tx => {
      await start(tx, { trigger: "x" });
      expect(await one(tx)).toMatchObject({ trigger_source: "unknown", cookie_state: "none", result: null });
      await tx.query(`SELECT public.app_login_attempt_finish($1, 'Bad Result')`, [ID]);
      expect((await one(tx)).result).toBeNull();
      await tx.query(`SELECT public.app_login_attempt_finish($1, 'code_rejected')`, [ID]);
      await tx.query(`SELECT public.app_login_attempt_finish($1, 'success')`, [ID]);
      await tx.query(`SELECT public.app_login_attempt_finish($1, 'flow_mismatch')`, [ID]);
      expect((await one(tx)).result).toBe("success");
      const other = "66666666-6666-4666-8666-666666666666";
      await start(tx, { id: other, cookie: true });
      expect((await tx.query(`SELECT cookie_state FROM public.app_login_attempts WHERE id = $1`, [other])).rows[0].cookie_state).toBe("invalid");
    });
  });

  it("一小時內滿 2000 筆就不再記；90 天前的清掉", async () => {
    const counts = await as("postgres", {}, async tx => {
      const seed = (n, age) => tx.exec(`INSERT INTO public.app_login_attempts (id, created_at, trigger_source, cookie_state, known_device, forced_prompt)
        SELECT gen_random_uuid(), now() - interval '${age}', 'button', 'none', false, false FROM generate_series(1, ${n})`);
      const count = async () => (await tx.query(`SELECT count(*)::int AS n FROM public.app_login_attempts`)).rows[0].n;
      await seed(1, "91 days");
      await seed(1999, "1 minute");
      await start(tx);
      const kept = await count();
      await start(tx, { id: "66666666-6666-4666-8666-666666666666" });
      return [kept, await count()];
    });
    expect(counts).toEqual([2000, 2000]);
  });

  it.each(["anon", "authenticated"])("%s 不能呼叫也不能讀", async (role) => {
    await expect(as(role, {}, tx => start(tx))).rejects.toThrow(/permission denied/);
    await expect(as(role, {}, tx => tx.query(`SELECT public.app_login_attempt_finish($1, 'success')`, [ID]))).rejects.toThrow(/permission denied/);
    await expect(as(role, {}, tx => tx.query(`SELECT * FROM public.app_login_attempts`))).rejects.toThrow(/permission denied/);
  });
});

describe("app_boot_perf：開機效能樣本（#776）", () => {
  const boot = {
    kind: "boot", logged_in: false, snapshot_hit: false, device: "ios", standalone: true,
    build_id: "20261218090000", first_tab_ms: 400, login_ready_ms: 100
  };
  const ranking = {
    kind: "plan-ranking", logged_in: true, snapshot_hit: false, device: "ios", standalone: true,
    build_id: "20261218090000", duration_ms: 220
  };
  const record = (tx, sample) => tx.query("SELECT public.app_boot_perf_record($1::jsonb)", [JSON.stringify(sample)]);

  it("stores kind-specific metrics through the service-role RPC", async () => {
    const rows = await asService(async tx => {
      await record(tx, boot);
      await record(tx, { ...boot, first_tab_ms: null, login_ready_ms: 120000 });
      await record(tx, ranking);
      return (await tx.query("SELECT kind, logged_in, first_tab_ms, login_ready_ms, duration_ms FROM public.app_boot_perf ORDER BY id")).rows;
    });
    expect(rows).toEqual([
      { kind: "boot", logged_in: false, first_tab_ms: 400, login_ready_ms: 100, duration_ms: null },
      { kind: "boot", logged_in: false, first_tab_ms: null, login_ready_ms: 120000, duration_ms: null },
      { kind: "plan-ranking", logged_in: true, first_tab_ms: null, login_ready_ms: null, duration_ms: 220 }
    ]);
    await expect(asService(tx => record(tx, { ...boot, first_tab_ms: 120001 }))).rejects.toThrow(/check constraint/);
  });

  it.each([
    { ...boot, login_ready_ms: -1 },
    { ...boot, login_ready_ms: 120001 },
    { ...boot, first_tab_ms: null, login_ready_ms: null },
    { ...boot, logged_in: true, first_tab_ms: null },
    { ...ranking, login_ready_ms: 100 }
  ])("rejects invalid login readiness or incomplete boot samples (%j)", async (data) => {
    await expect(asService(tx => record(tx, data))).rejects.toThrow(/check constraint/);
  });

  it("caps each kind over a rolling hour and deletes samples older than 90 days", async () => {
    const rows = await as("postgres", {}, async tx => {
      await tx.query(`INSERT INTO public.app_boot_perf (created_at, kind, logged_in, snapshot_hit, device, standalone, build_id, first_tab_ms)
        SELECT now() - interval '59 minutes', 'boot', false, false, 'ios', true, $1, 400 FROM generate_series(1, 999)
        UNION ALL SELECT now() - interval '61 minutes', 'boot', false, false, 'ios', true, $1, 400
        UNION ALL SELECT now() - interval '91 days', 'boot', false, false, 'ios', true, $1, 400`, [boot.build_id]);
      await tx.exec("SET LOCAL ROLE service_role");
      await record(tx, boot);
      await record(tx, boot);
      await record(tx, ranking);
      return (await tx.query(`SELECT kind, count(*)::int AS count
        FROM public.app_boot_perf GROUP BY kind ORDER BY kind`)).rows;
    });
    expect(rows).toEqual([{ kind: "boot", count: 1001 }, { kind: "plan-ranking", count: 1 }]);
  });

  it.each(["anon", "authenticated", "service_role"])("checks RPC grants for %s", async (role) => {
    const { rows: [privileges] } = await db.query(`SELECT
      has_function_privilege($1, 'public.app_boot_perf_record(jsonb)', 'EXECUTE') AS execute,
      has_table_privilege($1, 'public.app_boot_perf', 'INSERT') AS insert,
      has_table_privilege($1, 'public.app_boot_perf', 'SELECT') AS select`, [role]);
    expect(privileges).toEqual({ execute: role === "service_role", insert: false, select: role === "service_role" });
  });

  it("reports seven days of p50, p75, and sample counts grouped by event and client", async () => {
    const reportSql = readFileSync(new URL("./sql/boot-perf-percentiles.sql", import.meta.url), "utf8");
    const rows = await as("postgres", {}, async tx => {
      await tx.query(`INSERT INTO public.app_boot_perf (created_at, kind, logged_in, snapshot_hit, device, standalone, build_id, first_tab_ms)
        VALUES (now() - interval '8 days', 'boot', false, false, 'ios', true, $1, 1000)`, [boot.build_id]);
      await record(tx, boot);
      await record(tx, { ...boot, first_tab_ms: 800, login_ready_ms: 300 });
      await record(tx, { ...boot, logged_in: true, device: "android", standalone: false, login_ready_ms: null });
      await record(tx, ranking);
      return (await tx.query(reportSql)).rows;
    });
    expect(rows).toMatchObject([
      { kind: "boot", logged_in: false, device: "ios", standalone: true, samples: 2, first_tab_p50_p75_ms: [600, 700], login_ready_p50_p75_ms: [200, 250] },
      { kind: "boot", logged_in: true, device: "android", standalone: false, samples: 1, first_tab_p50_p75_ms: [400, 400], login_ready_p50_p75_ms: null },
      { kind: "plan-ranking", samples: 1, first_tab_p50_p75_ms: null, login_ready_p50_p75_ms: null, ranking_p50_p75_ms: [220, 220] }
    ]);
  });
});

describe("後台唯讀名單（admin_console_viewers，#742）", () => {
  const setViewer = (tx, actor, profileId, enabled, reason = null) => tx.query(
    `SELECT public.admin_api_viewer_set($1, 'admin', $2, $3, $4, 'req-742') AS result`, [actor, profileId, enabled, reason]
  ).then(({ rows: [row] }) => row.result);
  const planOptions = (tx, actor) => tx.query(`SELECT public.admin_api_plan_options($1) AS result`, [actor]);
  const asPostgres = (tx, sql, params) => tx.exec(`SET LOCAL ROLE postgres`)
    .then(() => tx.query(sql, params))
    .finally(() => tx.exec(`SET LOCAL ROLE service_role`));
  /** 先把 ids.member 加進名單，再做 fn（整個在同一個交易、做完 rollback） */
  const withViewer = fn => asService(async tx => {
    await setViewer(tx, ids.admin, ids.member, true);
    return fn(tx);
  });

  it("系統管理員加入、移除：名單、操作者旗標、稽核都在同一個交易；沒有變化不記稽核", async () => {
    const out = await asService(async tx => {
      await asPostgres(tx, `INSERT INTO public.user_identities (profile_id, provider, provider_user_id, is_primary) VALUES ($1, 'logto', 'viewer-sub-742', TRUE)`, [ids.member]);
      const actor = async () => (await tx.query(`SELECT public.admin_api_actor('viewer-sub-742') AS a`)).rows[0].a;
      const before = await actor();
      const added = await setViewer(tx, ids.admin, ids.member, true, "協助看報表");
      const again = await setViewer(tx, ids.admin, ids.member, true);
      const during = await actor();
      const removed = await setViewer(tx, ids.admin, ids.member, false);
      const removedAgain = await setViewer(tx, ids.admin, ids.member, false);
      const after = await actor();
      const { rows: events } = await asPostgres(tx,
        `SELECT action, actor_id, target_user_id, changes, reason FROM audit.admin_events
         WHERE action LIKE 'console_viewer.%' ORDER BY id`);
      return { before, added, again, during, removed, removedAgain, after, events };
    });
    expect(out.before.console_viewer).toBe(false);
    expect(out.added.changed).toBe(true);
    expect(out.added.viewers).toEqual([expect.objectContaining({
      profile_id: ids.member, name: "測試會友 0001", role_code: "member", added_by_name: "測試管理員", pastoral_zone: "牧區 A-1"
    })]);
    expect(out.added.viewers[0].email_masked).not.toBe("member@example.invalid");
    expect(out.again.changed).toBe(false);
    expect(out.during.console_viewer).toBe(true);
    expect(out.removed).toEqual({ changed: true, viewers: [] });
    expect(out.removedAgain.changed).toBe(false);
    expect(out.after.console_viewer).toBe(false);
    expect(out.events).toEqual([
      { action: "console_viewer.add", actor_id: ids.admin, target_user_id: ids.member, changes: { console_viewer: { before: false, after: true } }, reason: "協助看報表" },
      { action: "console_viewer.remove", actor_id: ids.admin, target_user_id: ids.member, changes: { console_viewer: { before: true, after: false } }, reason: null }
    ]);
  });

  // #756：外層檢查放行名單，但裡面呼叫的函式只認系統管理員 → 唯讀的人被擋（首頁、報表出錯）。
  // 每一支用 admin_api_assert_console_reader 的函式都要在這裡用唯讀身分實際跑一次（含裡面呼叫的函式）。
  const VIEWER_TEAM = "40000000-0000-4000-8000-000000000756";
  const VIEWER_READ_CALLS = {
    "admin_api_home_counts(p_actor_id uuid, p_global_plan_id uuid)": [`SELECT public.admin_api_home_counts($1, $2) AS r`, "plan"],
    "admin_api_plan_info(p_actor_id uuid, p_global_plan_id uuid)": [`SELECT public.admin_api_plan_info($1, $2) AS r`, "plan"],
    "admin_api_plan_options(p_actor_id uuid)": [`SELECT public.admin_api_plan_options($1) AS r`],
    "admin_api_plan_people(p_actor_id uuid, p_actor_role text, p_global_plan_id uuid, p_preset_key text, p_audit boolean, p_request_id text)":
      [`SELECT public.admin_api_plan_people($1, 'member', $2, NULL, TRUE, 'req-756') AS r`, "plan"],
    "admin_api_plan_quiz(p_actor_id uuid, p_global_plan_id uuid, p_preset_key text)": [`SELECT public.admin_api_plan_quiz($1, $2, NULL) AS r`, "plan"],
    "admin_api_reading_usage(p_actor_id uuid, p_from date, p_to date)": [`SELECT public.admin_api_reading_usage($1, CURRENT_DATE - 6, CURRENT_DATE) AS r`],
    "admin_api_registration_stats(p_actor_id uuid, p_global_plan_id uuid)": [`SELECT public.admin_api_registration_stats($1, $2) AS r`, "plan"],
    "admin_api_team_detail(p_actor_id uuid, p_actor_role text, p_team_id uuid, p_preset_key text, p_request_id text)":
      [`SELECT public.admin_api_team_detail($1, 'member', $2, NULL, 'req-756') AS r`, "team"],
    "admin_api_team_history(p_actor_id uuid, p_team_id uuid)": [`SELECT public.admin_api_team_history($1, $2) AS r`, "team"],
    "admin_api_team_info(p_actor_id uuid, p_team_id uuid)": [`SELECT public.admin_api_team_info($1, $2) AS r`, "team"],
    "admin_api_team_lineage(p_actor_id uuid, p_team_id uuid)": [`SELECT public.admin_api_team_lineage($1, $2) AS r`, "team"],
    "admin_api_team_list(p_actor_id uuid, p_actor_role text, p_global_plan_id uuid, p_preset_key text, p_request_id text)":
      [`SELECT public.admin_api_team_list($1, 'member', $2, NULL, 'req-756') AS r`, "plan"],
    "admin_api_team_search(p_actor_id uuid, p_query text)": [`SELECT public.admin_api_team_search($1, '測試') AS r`]
  };
  const runViewerReads = actor => asService(async tx => {
    await setViewer(tx, ids.admin, ids.member, true);
    await asPostgres(tx,
      `INSERT INTO public.reading_teams (id, global_plan_id, division, name, captain_id, invite_code) VALUES ($1, $2, 3, '唯讀測試隊', $3, 'VIEW75601')`,
      [VIEWER_TEAM, ids.plan, ids.other]);
    const out = {};
    for (const [fn, [sql, extra]] of Object.entries(VIEWER_READ_CALLS)) {
      const params = [actor, ...(extra === "plan" ? [ids.plan] : extra === "team" ? [VIEWER_TEAM] : [])];
      await tx.exec(`SAVEPOINT viewer_read`);
      try {
        const { rows: [row] } = await tx.query(sql, params);
        out[fn] = { ok: true, result: row.r };
        await tx.exec(`RELEASE SAVEPOINT viewer_read`);
      } catch (error) {
        out[fn] = { ok: false, error: String(error.message) };
        await tx.exec(`ROLLBACK TO SAVEPOINT viewer_read`);
      }
    }
    return out;
  });

  it("每一支唯讀名單能讀的函式，唯讀的人實際呼叫都成功（含裡面呼叫的函式，#756）", async () => {
    const { rows } = await asService(tx => asPostgres(tx,
      `SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS f
       FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.prosrc LIKE '%admin_api_assert_console_reader(%' ORDER BY 1`));
    // 新增用 admin_api_assert_console_reader 的函式要加進 VIEWER_READ_CALLS
    expect(rows.map(row => row.f)).toEqual(Object.keys(VIEWER_READ_CALLS).sort());
    const out = await runViewerReads(ids.member);
    const failed = Object.entries(out).filter(([, value]) => !value.ok).map(([fn, value]) => `${fn}: ${value.error}`);
    expect(failed).toEqual([]);
    // 首頁：唯讀的人不算小測驗那一格
    expect(out["admin_api_home_counts(p_actor_id uuid, p_global_plan_id uuid)"].result.quiz).toBeNull();
  });

  it("系統管理員的首頁照舊有小測驗那一格；不在名單上的人呼叫統計函式仍被擋（#756）", async () => {
    const home = await asService(tx => tx.query(`SELECT public.admin_api_home_counts($1, $2) AS r`, [ids.admin, ids.plan]));
    expect(home.rows[0].r.quiz).toEqual(expect.objectContaining({ date: expect.any(String) }));
    await expect(asService(tx => tx.query(`SELECT public.admin_get_reading_activity(CURRENT_DATE - 6, CURRENT_DATE, $1)`, [ids.other])))
      .rejects.toThrow(/reading_activity_admin_required/);
    await expect(asService(tx => tx.query(`SELECT public.admin_get_reading_activity_l7(CURRENT_DATE, $1)`, [ids.other])))
      .rejects.toThrow(/reading_activity_admin_required/);
    await expect(asService(tx => tx.query(`SELECT public.admin_get_reading_hour_heatmap(CURRENT_DATE - 6, CURRENT_DATE, $1)`, [ids.other])))
      .rejects.toThrow(/reading_activity_admin_required/);
    await expect(asService(tx => tx.query(`SELECT public.get_admin_registration_statistics($1, $2)`, [ids.plan, ids.other])))
      .rejects.toThrow(/registration_statistics_admin_required/);
  });

  it("名單上的人：讀的函式放行；會改資料的、名單本身都擋（forbidden）", async () => {
    const options = await withViewer(tx => planOptions(tx, ids.member));
    expect(options.rows[0].result).toBeTruthy();
    await expect(withViewer(tx => tx.query(
      `SELECT public.admin_api_team_recompute_status($1, 'member', $2, NULL, 'req')`, [ids.member, ids.plan]
    ))).rejects.toThrow(/forbidden/);
    await expect(withViewer(tx => tx.query(
      `SELECT public.admin_api_care_remind($1, 'member', $2, $3, 'k', 'care', '加油', 'req')`, [ids.member, ids.other, ids.plan]
    ))).rejects.toThrow(/forbidden/);
    await expect(withViewer(tx => tx.query(`SELECT public.admin_api_viewer_list($1)`, [ids.member]))).rejects.toThrow(/forbidden/);
    await expect(withViewer(tx => setViewer(tx, ids.member, ids.other, true))).rejects.toThrow(/forbidden/);
  });

  it("不在名單上的會友、名單上但帳號停用的人：讀的函式也擋", async () => {
    await expect(asService(tx => planOptions(tx, ids.member))).rejects.toThrow(/forbidden/);
    await expect(withViewer(async tx => {
      await asPostgres(tx, `UPDATE public.profiles SET is_active = FALSE WHERE id = $1`, [ids.member]);
      return planOptions(tx, ids.member);
    })).rejects.toThrow(/forbidden/);
  });

  it("停用的帳號、系統管理員不能加入；找不到這個人回 NULL", async () => {
    await expect(asService(async tx => {
      await asPostgres(tx, `UPDATE public.profiles SET is_active = FALSE WHERE id = $1`, [ids.other]);
      return setViewer(tx, ids.admin, ids.other, true);
    })).rejects.toThrow(/account_inactive/);
    await expect(asService(tx => setViewer(tx, ids.admin, ids.admin, true))).rejects.toThrow(/already_admin/);
    expect(await asService(tx => setViewer(tx, ids.admin, "20000000-0000-4000-8000-0000000000ff", true))).toBeNull();
  });

  it("唯讀的人打開回報不標「管理員已讀」；系統管理員打開照舊標", async () => {
    const out = await withViewer(async tx => {
      const { rows: [report] } = await asPostgres(tx,
        `INSERT INTO public.issue_reports (user_id, category, description) VALUES ($1, 'bug', '測試回報') RETURNING id`, [ids.other]);
      const readAt = async () => (await asPostgres(tx, `SELECT admin_last_read_at FROM public.issue_reports WHERE id = $1`, [report.id])).rows[0].admin_last_read_at;
      const thread = await tx.query(`SELECT public.admin_api_report_thread($1, 'member', $2, FALSE, NULL, NULL) AS t`, [ids.member, report.id]);
      const afterViewer = await readAt();
      await tx.query(`SELECT public.admin_api_report_thread($1, 'admin', $2, FALSE, NULL, NULL)`, [ids.admin, report.id]);
      return { thread: thread.rows[0].t, afterViewer, afterAdmin: await readAt() };
    });
    expect(out.thread.report.id).toBeTruthy();
    expect(out.afterViewer).toBeNull();
    expect(out.afterAdmin).not.toBeNull();
  });

  it("client 不能直接呼叫；名單表連 service_role 都不能直接讀寫", async () => {
    await expect(as("authenticated", { sub: ids.adminAuth }, tx => tx.query(
      `SELECT public.admin_api_viewer_set($1, 'admin', $2, TRUE, NULL, NULL)`, [ids.admin, ids.member]
    ))).rejects.toThrow(/permission denied/);
    await expect(as("authenticated", { sub: ids.adminAuth }, tx => tx.query(`SELECT public.admin_api_viewer_list($1)`, [ids.admin])))
      .rejects.toThrow(/permission denied/);
    await expect(asService(tx => tx.query(`SELECT * FROM public.admin_console_viewers`))).rejects.toThrow(/permission denied/);
    await expect(asService(tx => tx.query(`SELECT public.admin_api_assert_console_reader($1)`, [ids.admin]))).rejects.toThrow(/permission denied/);
  });

  it("App 個人分頁的入口（#753）：回這個人在不在名單上，停用的帳號算不在；只給 service_role（nlc-data 注入本人）", async () => {
    const status = (tx, actor) => tx.query(`SELECT public.get_my_console_viewer_status($1) AS v`, [actor]).then(({ rows: [row] }) => row.v);
    expect(await asService(tx => status(tx, ids.member))).toBe(false);
    expect(await withViewer(tx => status(tx, ids.member))).toBe(true);
    expect(await withViewer(async tx => {
      await asPostgres(tx, `UPDATE public.profiles SET is_active = FALSE WHERE id = $1`, [ids.member]);
      return status(tx, ids.member);
    })).toBe(false);
    // 系統管理員的入口看角色，不看名單
    expect(await asService(tx => status(tx, ids.admin))).toBe(false);
    expect(await asService(tx => status(tx, null))).toBe(false);
    await expect(as("authenticated", { sub: ids.memberAuth }, tx => status(tx, ids.member))).rejects.toThrow(/permission denied/);
    await expect(as("anon", {}, tx => status(tx, null))).rejects.toThrow(/permission denied/);
  });
});

describe("後台唯讀名單看測驗結果（#743）", () => {
  const setViewer = (tx, profileId, enabled) => tx.query(
    `SELECT public.admin_api_viewer_set($1, 'admin', $2, $3, NULL, 'req-743')`, [ids.admin, profileId, enabled]
  );
  /** ids.member 加進唯讀名單，再做 fn（同一個交易、做完 rollback） */
  const withViewer = fn => asService(async tx => {
    await setViewer(tx, ids.member, true);
    return fn(tx);
  });
  const value = (tx, sql, params) => tx.query(sql, params).then(({ rows: [row] }) => row.r);
  const LQ_READS = [
    [`SELECT public.admin_get_lightning_quiz_trend(NULL, NULL, $1) AS r`, "週趨勢"],
    [`SELECT public.admin_get_lightning_quiz_weeks(NULL, NULL, $1) AS r`, "週清單"],
    [`SELECT public.admin_get_lightning_quiz_week('2026-09-21', $1) AS r`, "每週統計"],
    [`SELECT public.admin_get_lightning_quiz_week_ranking('2026-09-21', $1) AS r`, "答對名單"],
    [`SELECT public.admin_list_lightning_quiz_vouchers(NULL, $1) AS r`, "兌換券"],
    // #747：題目清單（含草稿與正解）也放行唯讀名單
    [`SELECT public.admin_list_lightning_quiz_questions(NULL, NULL, $1) AS r`, "題目清單"]
  ];
  const NO_QUESTION = "20000000-0000-4000-8000-0000000007f3";

  it("雲柱：統計、得獎與兌換的讀取函式放行唯讀名單", async () => {
    const out = await withViewer(async tx => {
      const results = [];
      for (const [sql] of LQ_READS) results.push(await value(tx, sql, [ids.member]));
      return results;
    });
    out.forEach((result, index) => expect(result, LQ_READS[index][1]).toBeTruthy());
    // 作答明細：通過權限檢查才會走到「找不到題目」
    await expect(withViewer(tx => tx.query(`SELECT public.admin_get_lightning_quiz_results($1, $2)`, [NO_QUESTION, ids.member])))
      .rejects.toThrow(/lightning_quiz_not_found/);
  });

  it("雲柱：不在名單上的會友、被移出名單的人都讀不到", async () => {
    for (const [sql, label] of LQ_READS) {
      await expect(asService(tx => tx.query(sql, [ids.member])), label).rejects.toThrow(/lightning_quiz_admin_required/);
    }
    await expect(withViewer(async tx => {
      await setViewer(tx, ids.member, false);
      return tx.query(LQ_READS[0][0], [ids.member]);
    })).rejects.toThrow(/lightning_quiz_admin_required/);
  });

  it("雲柱：會改資料的仍只給系統管理員（出題、排程、刪除、匯入、更正、公布、撤下、兌換、改期限）", async () => {
    const writes = [
      [`SELECT public.admin_upsert_lightning_quiz_question(NULL, CURRENT_DATE, '09:00', '10:00', 'single', '{}'::jsonb, '0'::jsonb, NULL, $1)`, []],
      [`SELECT public.admin_publish_lightning_quiz_week_ranking('2026-09-21', '{}'::jsonb, 1, $1)`, []],
      [`SELECT public.admin_revoke_lightning_quiz_week_ranking('2026-09-21', $1)`, []],
      [`SELECT public.admin_set_lightning_quiz_voucher_redeemed($2, TRUE, $1)`, [NO_QUESTION]],
      [`SELECT public.admin_set_lightning_quiz_vouchers_expiry(ARRAY[$2]::uuid[], CURRENT_DATE + 10, $1)`, [NO_QUESTION]]
    ];
    for (const [sql, extra] of writes) {
      await expect(withViewer(tx => tx.query(sql, [ids.member, ...extra])), sql).rejects.toThrow(/lightning_quiz_admin_required/);
    }
  });

  it("雲柱題目（#747）：唯讀名單看得到草稿與正解；答對名單只有系統管理員看得到誰在唯讀名單上", async () => {
    const out = await withViewer(async tx => {
      const questionId = (await tx.query(
        `INSERT INTO public.lightning_quiz_questions (rise_date, rise_time_start, rise_time_end, question_type, payload, answer_key, status)
         VALUES ('2026-09-28', '07:00', '10:00', 'single', $1::jsonb, '1'::jsonb, 'published') RETURNING id`,
        [JSON.stringify({ stem: "題目", options: ["甲", "乙"] })]
      )).rows[0].id;
      const draftId = (await tx.query(
        `INSERT INTO public.lightning_quiz_questions (rise_date, rise_time_start, rise_time_end, question_type, payload, answer_key)
         VALUES ('2099-01-05', '07:00', '10:00', 'single', $1::jsonb, '0'::jsonb) RETURNING id`,
        [JSON.stringify({ stem: "草稿", options: ["甲", "乙"] })]
      )).rows[0].id;
      for (const [userId, ms] of [[ids.member, 3000], [ids.other, 3500]]) {
        await tx.query(
          `INSERT INTO public.lightning_quiz_attempts (question_id, user_id, completed_at, elapsed_ms, response, is_correct)
           VALUES ($1, $2, now(), $3, '1'::jsonb, TRUE)`, [questionId, userId, ms]
        );
      }
      const flags = async actor => Object.fromEntries(
        (await value(tx, `SELECT public.admin_get_lightning_quiz_week_ranking('2026-09-28', $1) AS r`, [actor]))
          .days.flatMap(day => day.candidates).map(c => [c.userId, c.isViewer])
      );
      return {
        questions: await value(tx, `SELECT public.admin_list_lightning_quiz_questions(NULL, NULL, $1) AS r`, [ids.member]),
        draftId,
        asAdmin: await flags(ids.admin),
        asViewer: await flags(ids.member)
      };
    });
    const draft = out.questions.find(question => question.id === out.draftId);
    expect(draft).toMatchObject({ status: "draft", answerKey: 0 });
    expect(out.asAdmin).toEqual({ [ids.member]: true, [ids.other]: false });
    expect(out.asViewer).toEqual({ [ids.member]: false, [ids.other]: false });
  });

  it("大測驗：唯讀名單看全教會統計；試卷清單只有標題與狀態、不列準備中的卷", async () => {
    const draft = "20000000-0000-4000-8000-0000000007f4";
    const out = await withViewer(async tx => {
      await seedExamFixture(tx);
      await seedExamPaper(tx, draft, { status: "draft" });
      return {
        papers: await value(tx, `SELECT public.exam_list_result_papers($1) AS r`, [ids.member]),
        stats: await value(tx, `SELECT public.exam_get_stats($1, $2) AS r`, [EX.paper, ids.member])
      };
    });
    const listed = out.papers.papers.map(paper => paper.id);
    expect(listed).toEqual(expect.arrayContaining([EX.paper, EX.plainPaper, EX.emptyPaper]));
    expect(listed).not.toContain(draft);
    for (const paper of out.papers.papers) expect(Object.keys(paper).sort()).toEqual(["closeAt", "id", "openAt", "status", "title"]);
    expect(out.stats.scope).toBe("all");
    expect(out.stats.prVisible).toBe(true);
  });

  it("大測驗：不在名單上的會友讀不到；唯讀名單也不能匯出、不能看題目", async () => {
    await expect(asService(async tx => {
      await seedExamFixture(tx);
      return tx.query(`SELECT public.exam_list_result_papers($1)`, [ids.member]);
    })).rejects.toThrow(/exam_admin_required/);
    await expect(asService(async tx => {
      await seedExamFixture(tx);
      return tx.query(`SELECT public.exam_get_stats($1, $2)`, [EX.paper, ids.member]);
    })).rejects.toThrow(/exam_admin_required/);
    await expect(withViewer(async tx => {
      await seedExamFixture(tx);
      return tx.query(`SELECT public.exam_export_answers($1, $2)`, [EX.paper, ids.member]);
    })).rejects.toThrow(/exam_admin_required/);
    await expect(withViewer(async tx => {
      await seedExamFixture(tx);
      return tx.query(`SELECT public.exam_get_paper_admin($1, $2)`, [EX.paper, ids.member]);
    })).rejects.toThrow(/exam_admin_required/);
  });

  it("試卷清單只給 service_role（nlc-data）；判斷函式誰都不能直接呼叫", async () => {
    await expect(as("authenticated", { sub: ids.adminAuth }, tx => tx.query(`SELECT public.exam_list_result_papers()`)))
      .rejects.toThrow(/permission denied/);
    await expect(asService(tx => tx.query(`SELECT public._quiz_results_reader($1)`, [ids.admin])))
      .rejects.toThrow(/permission denied/);
  });
});

describe("過期計畫開放補讀第一遍（global_plans.makeup_open，#748）", () => {
  const ENDED_PLAN = "40000000-0000-4000-8000-000000000748";
  const ENROLLMENT = "41000000-0000-4000-8000-000000000748";

  /**
   * 以資料庫擁有者身分執行，結束後一律 rollback。
   * 準備一個早已截止（寬限期也過了）的固定日期計畫，會友已報名、第一遍讀了創世記 1 章。
   */
  async function withEndedPlan({ makeupOpen = false, currentRound = 1, graceDays = 0, endDate = "2026-01-31" } = {}, fn) {
    let result;
    let failure;
    try {
      await db.transaction(async tx => {
        try {
          await tx.exec(`SET LOCAL session_replication_role = replica`);
          await tx.query(
            `INSERT INTO public.global_plans (id, name, start_date, end_date, grace_days, target_books)
             VALUES ($1, '已截止計畫', '2026-01-01', $2, $3, ARRAY['GEN'])`,
            [ENDED_PLAN, endDate, graceDays]
          );
          await tx.query(
            `INSERT INTO public.reading_plans (id, user_id, global_plan_id, name, start_date, end_date, target_books, current_round)
             VALUES ($1, $2, $3, '已截止計畫', '2026-01-01', $4, ARRAY['GEN'], $5)`,
            [ENROLLMENT, ids.member, ENDED_PLAN, endDate, currentRound]
          );
          await tx.query(
            `INSERT INTO public.reading_logs (user_id, plan_id, book, chapter, round) VALUES ($1, $2, '創世記', 1, 1)`,
            [ids.member, ENROLLMENT]
          );
          await tx.exec(`SET LOCAL session_replication_role = DEFAULT`);
          await tx.query(`UPDATE public.global_plans SET makeup_open = $2 WHERE id = $1`, [ENDED_PLAN, makeupOpen]);
          result = await fn(tx);
        } catch (error) {
          failure = error;
        }
        await tx.rollback();
      });
    } catch (error) {
      if (!failure && !/rollback|aborted/i.test(String(error?.message))) throw error;
    }
    if (failure) throw failure;
    return result;
  }

  /** 在 savepoint 裡執行，回傳錯誤訊息（成功回 null），交易不會因為一次失敗就中止。 */
  async function attempt(tx, sql, params = []) {
    await tx.exec(`SAVEPOINT makeup_attempt`);
    try {
      await tx.query(sql, params);
      await tx.exec(`RELEASE SAVEPOINT makeup_attempt`);
      return null;
    } catch (error) {
      await tx.exec(`ROLLBACK TO SAVEPOINT makeup_attempt`);
      return String(error?.message || error);
    }
  }

  const insertLog = (tx, chapter, round) => attempt(tx,
    `INSERT INTO public.reading_logs (user_id, plan_id, book, chapter, round) VALUES ($1, $2, '創世記', $3, $4)`,
    [ids.member, ENROLLMENT, chapter, round]);
  const deleteLog = (tx, chapter, round) => attempt(tx,
    `DELETE FROM public.reading_logs WHERE plan_id = $1 AND book = '創世記' AND chapter = $2 AND round = $3`,
    [ENROLLMENT, chapter, round]);

  it("新欄位預設關閉", async () => {
    const { rows } = await db.query(
      `SELECT column_default, is_nullable FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'global_plans' AND column_name = 'makeup_open'`
    );
    expect(rows[0]).toMatchObject({ column_default: "false", is_nullable: "NO" });
  });

  it("沒開放補讀：截止＋寬限期過後照舊不能打卡、不能取消", async () => {
    await withEndedPlan({ makeupOpen: false }, async tx => {
      expect(await insertLog(tx, 2, 1)).toMatch(/reading_log_plan_closed/);
      expect(await deleteLog(tx, 1, 1)).toMatch(/reading_log_plan_closed/);
    });
  });

  it("開放補讀、還在第一遍：第一遍可以補打卡，也可以取消", async () => {
    await withEndedPlan({ makeupOpen: true }, async tx => {
      expect(await insertLog(tx, 2, 1)).toBeNull();
      expect(await deleteLog(tx, 1, 1)).toBeNull();
      const { rows } = await tx.query(`SELECT chapter FROM public.reading_logs WHERE plan_id = $1 ORDER BY chapter`, [ENROLLMENT]);
      expect(rows.map(row => row.chapter)).toEqual([2]);
    });
  });

  it("開放補讀也不能寫進第二遍（只補讀第一遍）", async () => {
    await withEndedPlan({ makeupOpen: true }, async tx => {
      expect(await insertLog(tx, 2, 2)).toMatch(/reading_log_plan_closed/);
    });
  });

  it("已經進到第二遍的會友不開放補讀：第二遍新增、第一遍取消都擋", async () => {
    await withEndedPlan({ makeupOpen: true, currentRound: 2 }, async tx => {
      expect(await insertLog(tx, 2, 2)).toMatch(/reading_log_plan_closed/);
      expect(await insertLog(tx, 2, 1)).toMatch(/reading_log_plan_closed/);
      expect(await deleteLog(tx, 1, 1)).toMatch(/reading_log_plan_closed/);
    });
  });

  it("補讀中把 current_round 改成 2 也拿不到第二遍：之後所有打卡都被擋", async () => {
    await withEndedPlan({ makeupOpen: true }, async tx => {
      await tx.query(`UPDATE public.reading_plans SET current_round = 2 WHERE id = $1`, [ENROLLMENT]);
      expect(await insertLog(tx, 1, 2)).toMatch(/reading_log_plan_closed/);
      expect(await insertLog(tx, 2, 1)).toMatch(/reading_log_plan_closed/);
    });
  });

  it("關閉補讀後紀錄固定：新增、取消都擋", async () => {
    await withEndedPlan({ makeupOpen: true }, async tx => {
      expect(await insertLog(tx, 2, 1)).toBeNull();
      await tx.query(`UPDATE public.global_plans SET makeup_open = FALSE WHERE id = $1`, [ENDED_PLAN]);
      expect(await insertLog(tx, 3, 1)).toMatch(/reading_log_plan_closed/);
      expect(await deleteLog(tx, 2, 1)).toMatch(/reading_log_plan_closed/);
    });
  });

  it("寬限期內行為不變：任何一遍都照 #412 可以打卡", async () => {
    // 截止日在昨天以前、寬限 30 天 → 還在寬限期內
    const endDate = (await db.query(`SELECT ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Taipei')::DATE - 1)::TEXT AS d`)).rows[0].d;
    await withEndedPlan({ makeupOpen: false, currentRound: 2, graceDays: 30, endDate }, async tx => {
      expect(await insertLog(tx, 2, 2)).toBeNull();
    });
  });
});
