// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BIBLE_BOOK_CHAPTERS } from "../../supabase/functions/_shared/progress/bible-chapters.mjs";
import { openPersonalPlanStartDialog } from "./personal-plan-start-dialog.mjs";

const BOOKS = BIBLE_BOOK_CHAPTERS.map((book, index) => ({ ...book, section: index < 39 ? "old" : "new" }));
const $ = selector => document.querySelector(selector);
const click = selector => $(selector).click();
const submit = () => $("#personal-plan-start-dialog form").dispatchEvent(new Event("submit", { cancelable: true }));
const setDate = value => {
  $("#personal-plan-start-date").value = value;
  $("#personal-plan-start-date").dispatchEvent(new Event("change", { bubbles: true }));
};
const open = () => openPersonalPlanStartDialog({ bibleBooks: BOOKS });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-01-01T04:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("#801 自己安排讀經", () => {
  it("範本：選一份、按建立，不用打字", async () => {
    const pending = open();
    click('[data-start-template="new-testament"]');
    expect($("[data-start-preview]").textContent).toContain("2027-01-01 ～ 2027-12-30");
    expect($("[data-start-preview]").textContent).toContain("週一到週五");
    submit();
    await expect(pending).resolves.toMatchObject({
      name: "新約 52 週", isFixed: true, startDate: "2027-01-01", endDate: "2027-12-30", restWeekdays: [0, 6]
    });
    expect($("#personal-plan-start-dialog")).toBeNull();
  });

  it("改開始日期，結束日跟著移；早於今天不能建立", async () => {
    const pending = open();
    click('[data-start-template="john"]');
    setDate("2026-12-31");
    submit();
    expect($("[data-start-error]").textContent).toContain("不能早於今天");
    setDate("2027-02-01");
    submit();
    await expect(pending).resolves.toMatchObject({ startDate: "2027-02-01", endDate: "2027-02-21" });
  });

  it("確認頁開著跨過台北午夜，不能再用昨天建立", () => {
    vi.setSystemTime(new Date("2027-01-01T15:59:00Z")); // 台北 23:59
    void open();
    click('[data-start-template="john"]');
    vi.setSystemTime(new Date("2027-01-01T16:01:00Z"));
    submit();
    expect($("[data-start-error]").textContent).toContain("不能早於今天");
    expect($("#personal-plan-start-date").min).toBe("2027-01-02");
  });

  it("入口開著跨過午夜才選範本，預填的是新的今天", () => {
    vi.setSystemTime(new Date("2027-01-01T15:59:00Z"));
    void open();
    vi.setSystemTime(new Date("2027-01-01T16:01:00Z"));
    click('[data-start-template="john"]');
    expect($("#personal-plan-start-date").value).toBe("2027-01-02");
  });

  it("上一步按鈕排在關閉前面：手機返回鍵（app.js popstate）取第一個，就會先退一步", () => {
    void open();
    click('[data-start-template="john"]');
    const first = $("#personal-plan-start-dialog [data-start-back], #personal-plan-start-dialog [data-start-close]");
    expect(first.hasAttribute("data-start-back")).toBe(true);
    first.click();
    expect($("[data-start-template]")).not.toBeNull();
  });

  it("小幫手：三題答完先看預覽，名稱自動帶入、可以改", async () => {
    const pending = open();
    click("[data-start-helper]");
    click('[name="start-range"][value="custom"]');
    expect($("[data-start-books]").hidden).toBe(false);
    click('.personal-plan-book[value="約翰福音"]');
    click('[name="start-week"][value="weekdays"]');
    submit();
    expect($("#personal-plan-start-name").value).toBe("讀完約翰福音");
    expect($("[data-start-preview]").textContent).toContain("2027-01-01 ～ 2027-01-11");
    $("#personal-plan-start-name").value = "我的約翰福音";
    submit();
    await expect(pending).resolves.toMatchObject({ name: "我的約翰福音", books: ["約翰福音"], endDate: "2027-01-11", restWeekdays: [0, 6] });
  });

  it("小幫手漏選書卷時留在原地說明；從預覽退回來答案還在", () => {
    void open();
    click("[data-start-helper]");
    click('[name="start-range"][value="custom"]');
    submit();
    expect($("[data-start-error]").textContent).toContain("至少選一卷書");
    click('.personal-plan-book[value="羅馬書"]');
    click('[name="start-time"][value="5"]');
    submit();
    click("[data-start-back]");
    expect($('.personal-plan-book[value="羅馬書"]').checked).toBe(true);
    expect($('[name="start-time"][value="5"]').checked).toBe(true);
  });

  it("同一份範本再建立一次：名稱自動編號；改回同名會留在原地說明（#802）", async () => {
    const pending = openPersonalPlanStartDialog({ bibleBooks: BOOKS, takenNames: ["約翰福音 21 天"] });
    click('[data-start-template="john"]');
    expect($("#personal-plan-start-name").value).toBe("約翰福音 21 天（2）");
    setDate("2027-02-01");
    $("#personal-plan-start-name").value = "約翰福音 21 天";
    submit();
    expect($("[data-start-error]").textContent).toContain("同名");
    expect($("#personal-plan-start-date").value).toBe("2027-02-01");
    $("#personal-plan-start-name").value = "約翰福音 21 天（2）";
    submit();
    await expect(pending).resolves.toMatchObject({ name: "約翰福音 21 天（2）", startDate: "2027-02-01" });
  });

  it("小幫手的名稱也自動編號；轉到自己挑書卷一樣擋同名（#802）", () => {
    const options = { bibleBooks: BOOKS, takenNames: ["讀完四福音"] };
    void openPersonalPlanStartDialog(options);
    click("[data-start-helper]");
    submit();
    expect($("#personal-plan-start-name").value).toBe("讀完四福音（2）");
    void openPersonalPlanStartDialog(options);
    click("[data-start-manual]");
    $("#personal-plan-name").value = "讀完四福音";
    $("#personal-plan-dialog form").dispatchEvent(new Event("submit", { cancelable: true }));
    expect($("#personal-plan-error").textContent).toContain("同名");
  });

  it("自己挑書卷：換成原本的表單，取消就回傳 null", async () => {
    const pending = open();
    click("[data-start-manual]");
    expect($("#personal-plan-start-dialog")).toBeNull();
    expect(document.activeElement.id).toBe("personal-plan-name");
    click("[data-personal-plan-cancel]");
    await expect(pending).resolves.toBeNull();
  });

  it("關閉、Esc 都回傳 null", async () => {
    const first = open();
    click("[data-start-close]");
    await expect(first).resolves.toBeNull();
    const second = open();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await expect(second).resolves.toBeNull();
  });
});

describe("#804 插畫封面", () => {
  const cover = root => root.querySelector(".plan-cover-art");

  it("每份範本都有自己的封面；書名是文字、只出現一次，沒有給報讀軟體唸的圖片", () => {
    void open();
    const cards = [...document.querySelectorAll("[data-start-template]")];
    expect(cards).toHaveLength(8);
    for (const card of cards) {
      expect(cover(card).classList).toContain(`plan-cover-art--${card.dataset.startTemplate}`);
      expect(card.querySelector("img")).toBeNull();
      expect(cover(card).querySelector("strong").textContent).not.toBe("");
      expect(card.querySelectorAll("strong")).toHaveLength(1);
    }
  });

  it("小幫手和自己挑書卷排在範本前面", () => {
    void open();
    const first = $("[data-start-template]");
    for (const selector of ["[data-start-helper]", "[data-start-manual]"]) {
      expect($(selector).compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it("從確認頁按上一步：回到剛選的範本和原本的捲動位置", () => {
    void open();
    const form = $("#personal-plan-start-dialog form");
    form.scrollTop = 420;
    click('[data-start-template="new-testament"]');
    expect(form.scrollTop).toBe(0);
    click("[data-start-back]");
    expect(form.scrollTop).toBe(420);
    expect(document.activeElement).toBe($('[data-start-template="new-testament"]'));
  });

  it("確認頁：範本用同一張；小幫手依選的書卷", () => {
    void open();
    click('[data-start-template="psalms"]');
    expect(cover($("#personal-plan-start-dialog")).classList).toContain("plan-cover-art--psalms");
    click("[data-start-back]");
    click("[data-start-helper]");
    click('[name="start-range"][value="pentateuch"]');
    submit();
    expect(cover($("#personal-plan-start-dialog")).classList).toContain("plan-cover-art--pentateuch");
    click("[data-start-back]");
    click('[name="start-range"][value="all"]');
    submit();
    expect(cover($("#personal-plan-start-dialog")).classList).toContain("plan-cover-art--new-testament");
  });
});
