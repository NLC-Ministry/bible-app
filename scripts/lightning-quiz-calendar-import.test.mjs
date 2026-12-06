import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { currentMigrationSql } from "./migration-sql.mjs";
import {
  buildLightningQuizCalendar,
  isoWeekday,
  parseLightningImportText,
  planLightningImport,
  resolveImportDate
} from "../js/modules/lightning-quiz-schedule.mjs";

// #310：雲柱測驗一三五排程日曆＋文字匯入
const settings = { weekdays: [1, 3, 5], timeStart: "07:00", timeEnd: "10:00" };
// 2026-09-28 是週一
const now = { date: "2026-09-28", time: "08:00:00" };

describe("dates", () => {
  it("knows ISO weekdays", () => {
    expect(isoWeekday("2026-09-28")).toBe(1);
    expect(isoWeekday("2026-10-04")).toBe(7);
  });

  it("resolves M/D to the next occurrence and accepts full dates", () => {
    expect(resolveImportDate("10/9", "2026-09-28")).toBe("2026-10-09");
    expect(resolveImportDate("1/5", "2026-09-28")).toBe("2027-01-05");
    expect(resolveImportDate("9/28", "2026-09-28")).toBe("2026-09-28");
    expect(resolveImportDate("2026-10-09", "2026-09-28")).toBe("2026-10-09");
    expect(resolveImportDate("2/30", "2026-09-28")).toBe("");
    expect(resolveImportDate("下週三", "2026-09-28")).toBe("");
  });
});

describe("parseLightningImportText", () => {
  const text = [
    "[單選] 亞伯拉罕原本住在哪座城市？",
    "A. 哈蘭",
    "B. 吾珥",
    "答案：B",
    "",
    "日期：10/9",
    "時段：12:00-13:00",
    "[是非] 摩西在米甸住了四十年。",
    "答案：對",
    "",
    "日期：明天",
    "[是非] 錯的日期",
    "答案：對",
    "",
    "[單選] 沒有答案",
    "A. 一",
    "B. 二"
  ].join("\n");

  it("parses questions with optional 日期／時段 lines, and reports errors by question number", () => {
    const { items, errors } = parseLightningImportText(text, { today: "2026-09-28" });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ number: 1, date: null, timeStart: null, question: { type: "single", answerKey: 1 } });
    expect(items[1]).toMatchObject({ number: 2, date: "2026-10-09", timeStart: "12:00", timeEnd: "13:00", question: { type: "truefalse", answerKey: true } });
    expect(errors.map(error => error.number)).toEqual([3, 4]);
    expect(errors[0].message).toContain("看不懂日期");
  });

  // #718：只有「日期：」「時段：」的段落是標題，套用到下面的每一題，直到下一個標題；題目自己寫的優先
  it("applies a 日期／時段 heading to the questions below it", () => {
    const { items, errors } = parseLightningImportText([
      "日期：10/9",
      "時段：19:00-20:00",
      "",
      "[是非] 第一題",
      "答案：對",
      "",
      "時段：21:00-22:00",
      "[是非] 第二題自己的時段",
      "答案：對",
      "",
      "日期：10/12",
      "",
      "[是非] 第三題",
      "答案：錯"
    ].join("\n"), { today: "2026-09-28" });
    expect(errors).toEqual([]);
    expect(items.map(i => [i.number, i.date, i.timeStart, i.timeEnd])).toEqual([
      [2, "2026-10-09", "19:00", "20:00"],
      [3, "2026-10-09", "21:00", "22:00"],
      [5, "2026-10-12", null, null]
    ]);
  });

  it("rejects a time range that ends before it starts", () => {
    const { errors } = parseLightningImportText("時段：13:00-12:00\n[是非] x\n答案：對", { today: "2026-09-28" });
    expect(errors[0].message).toContain("結束時間要晚於開始時間");
  });

  it("merges matching rows with the same right text into one shared point (#588)", () => {
    const { items, errors } = parseLightningImportText(
      "[配對] 配對人物與身分\n彼得｜加利利漁夫\n安得烈｜加利利漁夫\n馬太｜稅吏",
      { today: "2026-09-28" }
    );
    expect(errors).toEqual([]);
    const { payload, answerKey } = items[0].question;
    expect(payload.right.map(item => item.text)).toEqual(["加利利漁夫", "稅吏"]);
    expect(answerKey[payload.left[0].id]).toBe(answerKey[payload.left[1].id]);
  });

  // #728：出題同工的寫法——▶️ 日期開一題、題幹可分段、👈 標正解、沒有題型標籤、選項字母後可以沒標點
  describe("▶️／👈 format (#728)", () => {
    const arrowText = [
      "▶️12/7",
      "小明在路上撿到一隻走失的羊。",
      "",
      "請問依照律法他該怎麼做？（請參考申命記22章）",
      "",
      "A. 留下來自己養",
      "B. 牽回去還給主人👈",
      "C. 賣掉換錢",
      "",
      "",
      "▶ 2026-12-09",
      "下列哪些人是利未支派的？",
      "A亞倫 👈🏻 ",
      "B約書亞",
      "C摩西👈"
    ].join("\n");

    it("splits questions on ▶️ lines, keeps stem paragraphs, and reads 👈 as the answer", () => {
      const { items, errors } = parseLightningImportText(arrowText, { today: "2026-11-29" });
      expect(errors).toEqual([]);
      expect(items).toHaveLength(2);
      expect(items[0]).toMatchObject({
        number: 1,
        date: "2026-12-07",
        timeStart: null,
        question: {
          type: "single",
          payload: {
            stem: "小明在路上撿到一隻走失的羊。\n請問依照律法他該怎麼做？（請參考申命記22章）",
            options: ["留下來自己養", "牽回去還給主人", "賣掉換錢"]
          },
          answerKey: 1
        }
      });
      expect(items[1]).toMatchObject({
        number: 2,
        date: "2026-12-09",
        question: { type: "multiple", payload: { stem: "下列哪些人是利未支派的？", options: ["亞倫", "約書亞", "摩西"] }, answerKey: [0, 2] }
      });
    });

    it("lets several questions share a day and takes a 時段 line under the ▶️ line", () => {
      const { items, errors } = parseLightningImportText([
        "▶️12/7", "時段：19:00-20:00", "第一題", "A. 甲👈", "B. 乙",
        "▶️12/7", "第二題", "A. 甲", "B. 乙👈"
      ].join("\n"), { today: "2026-11-29" });
      expect(errors).toEqual([]);
      expect(items.map(i => [i.number, i.date, i.timeStart, i.question.answerKey])).toEqual([
        [1, "2026-12-07", "19:00", 0],
        [2, "2026-12-07", null, 1]
      ]);
    });

    it("still honours a [題型] tag inside a ▶️ question", () => {
      const { items, errors } = parseLightningImportText([
        "▶️12/7", "[是非] 摩西在米甸住了四十年。", "答案：對",
        "▶️12/9", "[多選] 只有一個正解的多選題", "A. 甲👈", "B. 乙"
      ].join("\n"), { today: "2026-11-29" });
      expect(errors).toEqual([]);
      expect(items.map(i => [i.question.type, i.question.answerKey])).toEqual([["truefalse", true], ["multiple", [0]]]);
    });

    it("reports which ▶️ question is broken without dropping the others", () => {
      const { items, errors } = parseLightningImportText([
        "這行在第一個 ▶️ 之前",
        "▶️12/7", "沒有標正解", "A. 甲", "B. 乙",
        "▶️明天", "日期看不懂", "A. 甲👈", "B. 乙",
        "▶️12/9", "[單選] 單選卻有兩個正解", "A. 甲👈", "B. 乙👈",
        "▶️12/11", "選項跳號", "A. 甲👈", "C. 乙",
        "▶️12/14", "正常的題目", "A. 甲👈", "B. 乙"
      ].join("\n"), { today: "2026-11-29" });
      expect(items.map(i => i.date)).toEqual(["2026-12-14"]);
      expect(errors.map(e => e.number)).toEqual([1, 2, 3, 4, 5]);
      expect(errors[0].message).toContain("▶️");
      expect(errors[1].message).toContain("👈");
      expect(errors[2].message).toContain("看不懂日期");
      expect(errors[3].message).toContain("只能有一個");
      expect(errors[4].message).toContain("C. 乙");
    });
  });

  // #751：出題同工常用 1. 2. 3. 編號選項
  describe("numbered options (#751)", () => {
    it("reads 1. 2. 3. options with 👈 the same way as A. B. C.", () => {
      const { items, errors } = parseLightningImportText([
        "▶️12/7",
        "當以色列即將進迦南地時，耶和華特別吩咐避開西珥與亞捫人的地，因為耶和華已經將這兩塊地分別賜給亞伯拉罕的哪一位後裔與亞伯拉罕的哪一位親戚？",
        "",
        "1. 以掃與羅得👈",
        "2. 以掃與以實瑪利",
        "3. 羅得與雅各",
        "4. 以實瑪利與雅各",
        "",
        "▶️12/9",
        "老闆描述了這個石板的特點如下：",
        "小明聽了以後非常的興奮，請問下列四樣線索哪些根本是胡說八道？",
        "1. 這 1 塊石板上面刻著10條誡命👈",
        "2. 上面的文字是希臘文👈",
        "3. 第一條誡命是「要愛人如己」👈",
        "4. 用碳-14定年法確認是主前1000年的物品👈",
        "",
        "▶️12/11",
        "請問是哪幾項：",
        "1、縫補衣服👈",
        "2）修鞋子👈",
        "３．早餐店👈",
        "4: 搬家打包與帳棚拆裝",
        "5. 日常潔淨法規諮詢所"
      ].join("\n"), { today: "2026-12-06" });
      expect(errors).toEqual([]);
      expect(items.map(i => [i.date, i.question.type, i.question.answerKey])).toEqual([
        ["2026-12-07", "single", 0],
        ["2026-12-09", "multiple", [0, 1, 2, 3]],
        ["2026-12-11", "multiple", [0, 1, 2]]
      ]);
      expect(items[0].question.payload.options).toEqual(["以掃與羅得", "以掃與以實瑪利", "羅得與雅各", "以實瑪利與雅各"]);
      expect(items[1].question.payload.options[0]).toBe("這 1 塊石板上面刻著10條誡命");
      expect(items[2].question.payload.options).toEqual(["縫補衣服", "修鞋子", "早餐店", "搬家打包與帳棚拆裝", "日常潔淨法規諮詢所"]);
    });

    it("keeps stem lines that start with a number, and reads a numbered 答案 line", () => {
      const { items, errors } = parseLightningImportText([
        "▶️12/7",
        "10條誡命刻在兩塊石版上。",
        "1,000 萬是假的價錢。",
        "1.5 倍的錢也買不到。",
        "3：16 節說了什麼？",
        "1. 甲",
        "2. 乙",
        "答案：２"
      ].join("\n"), { today: "2026-12-06" });
      expect(errors).toEqual([]);
      expect(items[0].question).toMatchObject({
        type: "single",
        payload: { stem: "10條誡命刻在兩塊石版上。\n1,000 萬是假的價錢。\n1.5 倍的錢也買不到。\n3：16 節說了什麼？", options: ["甲", "乙"] },
        answerKey: 1
      });
    });

    it("reports mixed numbering, skipped numbers, and a missing option list", () => {
      const { items, errors } = parseLightningImportText([
        "▶️12/7", "混用", "1. 甲👈", "B. 乙",
        "▶️12/9", "跳號", "1. 甲👈", "3. 乙",
        "▶️12/11", "沒有選項", "1甲👈", "2乙"
      ].join("\n"), { today: "2026-12-06" });
      expect(items).toEqual([]);
      expect(errors.map(e => e.number)).toEqual([1, 2, 3]);
      expect(errors[0].message).toContain("混用");
      expect(errors[1].message).toContain("3. 乙");
      expect(errors[2].message).toBe("找不到選項（格式須為「A. 選項文字」或「1. 選項文字」）");
    });
  });

  it("accepts the lightning-only menu question (#612)", () => {
    const { items, errors } = parseLightningImportText(
      "[選單] 每種潔淨的動物帶幾隻？\n牛｜7\n豬｜0",
      { today: "2026-09-28" }
    );
    expect(errors).toEqual([]);
    const { type, payload, answerKey } = items[0].question;
    expect(type).toBe("menu");
    expect(answerKey).toEqual({ [payload.items[0].id]: 7 });
  });
});

describe("planLightningImport", () => {
  const item = (number, extra = {}) => ({ number, date: null, timeStart: null, timeEnd: null, question: { type: "truefalse", payload: { stem: `q${number}` }, answerKey: true }, ...extra });

  it("fills the next empty Mon/Wed/Fri that hasn't started, skipping taken days", () => {
    // 今天週一 08:00，07:00 的時段已經開始 → 從週三開始；週五已經有題目
    const { plan, errors } = planLightningImport([item(1), item(2), item(3)], {
      existingDates: ["2026-10-02"], settings, now
    });
    expect(errors).toEqual([]);
    expect(plan.map(p => [p.number, p.date, p.timeStart])).toEqual([
      [1, "2026-09-30", "07:00"], [2, "2026-10-05", "07:00"], [3, "2026-10-07", "07:00"]
    ]);
  });

  it("uses today when the default window hasn't started yet", () => {
    const { plan } = planLightningImport([item(1)], { existingDates: [], settings, now: { date: "2026-09-28", time: "06:00:00" } });
    expect(plan[0].date).toBe("2026-09-28");
  });

  it("puts pinned questions on their date first and keeps them out of the automatic slots", () => {
    const { plan } = planLightningImport([item(1), item(2, { date: "2026-09-30", timeStart: "12:00", timeEnd: "13:00" })], {
      existingDates: [], settings, now
    });
    expect(plan.map(p => [p.number, p.date, p.pinned, p.timeStart])).toEqual([[2, "2026-09-30", true, "12:00"], [1, "2026-10-02", false, "07:00"]]);
  });

  it("reports pinned dates that are full (5 a day) or already past", () => {
    const { errors } = planLightningImport([item(1, { date: "2026-10-02" }), item(2, { date: "2026-09-28" })], {
      existingDates: Array(5).fill("2026-10-02"), settings, now
    });
    expect(errors.map(e => e.number)).toEqual([1, 2]);
    expect(errors[0].message).toContain("排滿 5 題");
    expect(errors[1].message).toContain("已經過了");
  });

  // #718：同一天可以指定多題，連同已經有的最多 5 題；沒寫日期的仍只排進還空著的規則日
  it("lets several pinned questions share a day up to the daily limit", () => {
    const pinned = n => item(n, { date: "2026-09-30" });
    const { plan, errors } = planLightningImport([pinned(1), pinned(2), pinned(3), pinned(4), item(5)], {
      existingDates: ["2026-09-30", "2026-09-30"], settings, now
    });
    expect(plan.map(p => [p.number, p.date])).toEqual([
      [1, "2026-09-30"], [2, "2026-09-30"], [3, "2026-09-30"], [5, "2026-10-02"]
    ]);
    expect(errors.map(e => [e.number, e.message])).toEqual([[4, "2026-09-30 已經排滿 5 題了"]]);
  });
});

describe("buildLightningQuizCalendar", () => {
  it("lists four weeks of rule days from this Monday, marking missing and past days", () => {
    const weeks = buildLightningQuizCalendar({
      weekdays: [5, 1, 3],
      questions: [
        { id: "a", riseDate: "2026-09-28", status: "published", riseTimeStart: "07:00:00", riseTimeEnd: "10:00:00" },
        { id: "d", riseDate: "2026-10-02", status: "draft" },
        { id: "p", riseDate: "2026-10-02", status: "published", riseTimeStart: "07:00:00", riseTimeEnd: "10:00:00" }
      ],
      now: { date: "2026-09-30", time: "12:00:00" }
    });
    expect(weeks).toHaveLength(4);
    expect(weeks[0].days.map(d => d.date)).toEqual(["2026-09-28", "2026-09-30", "2026-10-02"]);
    expect(weeks[0].days[0]).toMatchObject({ stage: "ended", past: true, missing: false });
    expect(weeks[0].days[1]).toMatchObject({ question: null, past: false, missing: true });
    expect(weeks[0].days[2].question.id).toBe("p");
    expect(weeks[3].weekStart).toBe("2026-10-19");
  });

  // #718：一格列出那天每一題（已排程在前、再依時段），滿 5 題就不能再新增
  it("lists every question of a day and marks full days", () => {
    const q = (id, status, start) => ({ id, riseDate: "2026-10-05", status, riseTimeStart: start, riseTimeEnd: "23:00:00" });
    const weeks = buildLightningQuizCalendar({
      weekdays: [1],
      questions: [q("late", "published", "19:00:00"), q("draft", "draft", "07:00:00"), q("early", "published", "11:00:00")],
      now: { date: "2026-10-01", time: "12:00:00" }
    });
    const day = weeks[1].days[0];
    expect(day.date).toBe("2026-10-05");
    expect(day.questions.map(entry => [entry.question.id, entry.stage])).toEqual([
      ["early", "scheduled"], ["late", "scheduled"], ["draft", "draft"]
    ]);
    expect(day.question.id).toBe("early");
    expect(day).toMatchObject({ missing: false, full: false });
    const full = buildLightningQuizCalendar({
      weekdays: [1],
      questions: [1, 2, 3, 4, 5].map(n => q(`q${n}`, "draft", `0${n}:00:00`)),
      now: { date: "2026-10-01", time: "12:00:00" }
    });
    expect(full[1].days[0].full).toBe(true);
  });
});

describe("wiring", () => {
  // 匯入函式在 #612 改寫過，讀「現在的樣子」
  const migration = currentMigrationSql("20260927123111_lightning_quiz_calendar_import.sql");
  const nlcData = readFileSync("supabase/functions/nlc-data/index.ts", "utf8");

  it("import is all-or-nothing and checks the day limit again on the server (#718)", () => {
    // #718：同一批、同一天可以多題，只擋一天超過 5 題（含同一批前面寫入的）
    expect(migration).not.toContain("lightning_quiz_import_duplicate_date");
    expect(migration).not.toContain("lightning_quiz_date_taken");
    expect(migration).toContain("PERFORM public._lightning_quiz_assert_day_capacity(d, NULL);");
    expect(migration).toContain("IF p_schedule AND public._lightning_quiz_window_started(d, t_start) THEN");
  });

  it("settings table is closed to clients; every new function revokes before granting", () => {
    expect(migration).toContain("REVOKE ALL ON TABLE public.lightning_quiz_settings FROM PUBLIC, anon, authenticated;");
    for (const sig of [
      "admin_get_lightning_quiz_settings(uuid)",
      "admin_save_lightning_quiz_settings(smallint[], time, time, uuid)",
      "admin_import_lightning_quiz_questions(jsonb, boolean, uuid)"
    ]) {
      expect(migration).toContain(`REVOKE ALL ON FUNCTION public.${sig} FROM PUBLIC, anon, authenticated;`);
      expect(nlcData).toContain(`"${sig.slice(0, sig.indexOf("("))}"`);
    }
  });
});
