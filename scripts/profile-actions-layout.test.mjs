import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const html = readFileSync("index.html", "utf8");
const css = readFileSync("index.css", "utf8");

describe("profile action hierarchy", () => {
  // #765：四組，個人資料與設定不再混在「我的內容」裡；職務入口各看各的權限，自成一組。
  it("groups the profile list into 我的內容／帳號與設定／職務工具／APP 與協助", () => {
    const { document } = new JSDOM(html).window;
    const groups = [...document.querySelectorAll("#profile-settings-container .app-settings-group")].map(group => [
      group.querySelector(".profile-settings-section-label").textContent,
      [...group.querySelectorAll(".app-settings-item")].map(row => row.dataset.profileOpen || row.id)
    ]);
    expect(groups).toEqual([
      ["我的內容", ["highlights-notes", "exams", "badges", "vouchers"]],
      ["帳號與設定", ["personal-info", "preferences"]],
      ["職務工具", ["commentary-review", "voucher-merchant", "profile-admin-console-entry"]],
      ["APP 與協助", ["btn-share-app", "btn-release-onboarding-help", "btn-check-app-update"]]
    ]);
    expect(css).toContain(".profile-settings-section-label");
  });

  it("starts with every duty row hidden and collapses the group while none is visible", () => {
    const { document } = new JSDOM(html).window;
    const rows = [...document.querySelectorAll("#profile-duty-group .app-settings-item")];
    expect(rows.every(row => row.classList.contains("hidden"))).toBe(true);
    expect(css).toMatch(/#profile-duty-group:not\(:has\(\.app-settings-item:not\(\.hidden\)\)\)\s*\{\s*display:\s*none/);
  });

  it("uses chevrons only for navigation rows, not immediate actions", () => {
    const shareStart = html.indexOf('id="btn-share-app"');
    const helpStart = html.indexOf('id="btn-release-onboarding-help"');
    const shareMarkup = html.slice(shareStart, helpStart);
    expect(shareMarkup).not.toContain("app-settings-item__chevron");
    expect(html.slice(helpStart, html.indexOf('</button>', helpStart))).toContain("app-settings-item__chevron");
  });
});
