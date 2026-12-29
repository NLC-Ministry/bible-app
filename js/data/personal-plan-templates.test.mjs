import { describe, expect, it } from "vitest";
import { BIBLE_BOOK_CHAPTERS } from "../../supabase/functions/_shared/progress/bible-chapters.mjs";
import {
  HELPER_RANGES,
  PERSONAL_PLAN_TEMPLATES,
  booksOf,
  countChapters,
  coverForBooks,
  describeReadingWeekdays,
  helperDraft,
  resolvePlanDraft,
  templateDraft
} from "./personal-plan-templates.mjs";
import { buildPersonalPlanFields, buildPersonalPlanInsert } from "./personal-plans.mjs";

const BOOKS = BIBLE_BOOK_CHAPTERS.map((book, index) => ({ ...book, section: index < 39 ? "old" : "new" }));
const START = "2027-01-01"; // 週五

describe("#801 現成範本", () => {
  // issue #801 的表：章數、起訖總天數、每天約幾章
  it.each([
    ["john", 21, 21, 1],
    ["proverbs", 31, 31, 1],
    ["acts", 28, 28, 1],
    ["romans", 16, 16, 1],
    ["psalms", 150, 30, 5],
    ["gospels", 89, 30, 3],
    ["pentateuch", 187, 90, 2],
    ["new-testament", 260, 364, 1]
  ])("%s：%i 章、%i 天、每天約 %i 章", (id, chapters, days, perDay) => {
    const template = PERSONAL_PLAN_TEMPLATES.find(item => item.id === id);
    const plan = resolvePlanDraft(templateDraft(template, BOOKS), START, BOOKS);
    expect(template.days).toBe(days);
    expect(plan).toMatchObject({ ok: true, totalChapters: chapters, chaptersPerDay: perDay });
  });

  it("每個範本的草稿都能直接通過表單驗證，不必打字", () => {
    for (const template of PERSONAL_PLAN_TEMPLATES) {
      const draft = templateDraft(template, BOOKS);
      const plan = resolvePlanDraft(draft, START, BOOKS);
      expect(buildPersonalPlanFields({ ...draft, isFixed: true, startDate: plan.startDate, endDate: plan.endDate }, START).ok).toBe(true);
    }
  });

  it("新約範本不管星期幾開始都是 260 個讀經日", () => {
    const draft = templateDraft(PERSONAL_PLAN_TEMPLATES.find(item => item.id === "new-testament"), BOOKS);
    for (let day = 1; day <= 7; day += 1) {
      expect(resolvePlanDraft(draft, `2027-01-0${day}`, BOOKS).readingDays).toBe(260);
    }
  });
});

describe("#801 讀經小幫手", () => {
  it("範圍的章數", () => {
    const chapters = Object.fromEntries(HELPER_RANGES.map(range => [range.id, countChapters(booksOf(range, BOOKS), BOOKS)]));
    expect(chapters).toEqual({ gospels: 89, new: 260, pentateuch: 187, old: 929, all: 1189 });
  });

  it("每天 3 章讀約翰福音、週一到週五：7 個讀經日，結束日跳過週末", () => {
    const { draft } = helperDraft({ books: ["約翰福音"], chaptersPerDay: 3, restWeekdays: [0, 6] });
    expect(draft.name).toBe("讀完約翰福音");
    // 1/1 是週五 → 1/1、1/4～1/8、1/11
    expect(resolvePlanDraft(draft, START, BOOKS)).toMatchObject({ endDate: "2027-01-11", readingDays: 7, chaptersPerDay: 3 });
  });

  it("預覽寫實際的每天章數：羅馬書選 10 章，兩天讀完就是每天約 8 章", () => {
    const { draft } = helperDraft({ books: ["羅馬書"], chaptersPerDay: 10, restWeekdays: [] });
    expect(resolvePlanDraft(draft, START, BOOKS)).toMatchObject({ endDate: "2027-01-02", chaptersPerDay: 8 });
  });

  it("沒選書、七天都休息、超過 10 年都說明原因", () => {
    expect(helperDraft({ books: [], chaptersPerDay: 1 }).message).toContain("至少選一卷書");
    expect(helperDraft({ books: ["羅馬書"], chaptersPerDay: 1, restWeekdays: [0, 1, 2, 3, 4, 5, 6] }).message).toContain("至少要選一天");
    const { draft } = helperDraft({ title: "整本聖經", books: booksOf({ section: "all" }, BOOKS), chaptersPerDay: 1, restWeekdays: [0, 1, 2, 3, 4, 5] });
    expect(resolvePlanDraft(draft, START, BOOKS)).toMatchObject({ ok: false });
  });

  it("讀經日的說法", () => {
    expect(describeReadingWeekdays([])).toBe("每天");
    expect(describeReadingWeekdays([0, 6])).toBe("週一到週五");
    expect(describeReadingWeekdays([1, 2, 3, 4, 5])).toBe("每週六、日");
  });
});

describe("#801 休息日寫進 reading_plans", () => {
  const input = { name: "x", books: ["羅馬書"], startDate: START, endDate: "2027-01-31" };

  it("有給休息日：天數與休息日一致（資料庫 CHECK 的規則），新增時不被預設值蓋掉", () => {
    const { fields } = buildPersonalPlanFields({ ...input, restWeekdays: [6, 0, 6, 9] }, START);
    expect(buildPersonalPlanInsert("u", fields)).toMatchObject({ reading_days_per_week: 5, rest_weekdays: [0, 6] });
  });

  it("沒給就不帶這兩欄：編輯不會動到原本的安排，新增預設每天讀", () => {
    const { fields } = buildPersonalPlanFields(input, START);
    expect(fields).not.toHaveProperty("rest_weekdays");
    expect(buildPersonalPlanInsert("u", fields)).toMatchObject({ reading_days_per_week: 7, rest_weekdays: [] });
  });

  it("整段日期都是休息日就擋下", () => {
    const weekend = { ...input, startDate: "2027-01-02", endDate: "2027-01-03", restWeekdays: [0, 6] };
    expect(buildPersonalPlanFields(weekend, START)).toMatchObject({ ok: false, message: expect.stringContaining("休息日") });
  });
});

describe("#804 依書卷配封面", () => {
  const section = name => BOOKS.filter(book => book.section === name).map(book => book.name);

  it("每份範本都配到自己的封面", () => {
    for (const template of PERSONAL_PLAN_TEMPLATES) {
      expect(coverForBooks(booksOf(template, BOOKS), BOOKS)).toBe(template.id);
    }
  });

  it("書卷順序、重複不影響", () => {
    expect(coverForBooks(["約翰福音", "路加福音", "馬可福音", "馬太福音", "約翰福音"], BOOKS)).toBe("gospels");
    expect(coverForBooks([...section("new")].reverse(), BOOKS)).toBe("new-testament");
  });

  it.each([
    [["馬太福音"], "gospels"],
    [["馬可福音", "約翰福音"], "gospels"],
    [["創世記"], "pentateuch"],
    [["以賽亞書"], "new-testament"],
    [["約翰福音", "羅馬書"], "new-testament"],
    [["詩篇", "箴言"], "new-testament"],
    [[], "new-testament"],
    [undefined, "new-testament"]
  ])("%j → %s", (books, cover) => {
    expect(coverForBooks(books, BOOKS)).toBe(cover);
  });

  it("舊約、整本聖經用通用封面", () => {
    expect(coverForBooks(section("old"), BOOKS)).toBe("new-testament");
    expect(coverForBooks(BOOKS.map(book => book.name), BOOKS)).toBe("new-testament");
  });
});
