/** @vitest-environment jsdom */
// #765：個人固定在最右；組長以上多一個「牧養」（原名「管理」），排在個人左邊。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { renderProfileView } from "../js/modules/profile.js";

const html = readFileSync("index.html", "utf8");
const utils = readFileSync("js/utils.js", "utf8");
const state = readFileSync("js/state.js", "utf8");

const NAVS = { 手機底部列: ".mobile-nav-bar .mobile-nav-btn", 桌機頂部列: ".nav-tabs .tab-btn" };
const labels = (selector, { visibleOnly = false } = {}) => [...document.querySelectorAll(selector)]
  .filter(btn => !visibleOnly || !btn.classList.contains("hidden"))
  .map(btn => btn.textContent.trim());

// js/utils.js 靠一串副作用 import 載入，這裡只取出唯一的那份顯示判斷來跑
const start = utils.indexOf("function updateAdminNavVisibility()");
const source = utils.slice(start, utils.indexOf("\n}", start) + 2);
const run = (role, offlineMode = false) => new Function(
  "state", "getUserRoleCode", "document", `${source.replace(/\r/g, "")}\nupdateAdminNavVisibility();`
)({ currentUser: role ? { role } : null, offlineMode }, user => user.role, document);

describe("主要分頁順序（#765）", () => {
  beforeEach(() => {
    document.body.innerHTML = new DOMParser().parseFromString(html, "text/html").body.innerHTML;
  });

  for (const [name, selector] of Object.entries(NAVS)) {
    it(`${name}：首頁／讀經／計畫／牧養／個人`, () => {
      expect(labels(selector)).toEqual(["首頁", "讀經", "計畫", "牧養", "個人"]);
    });

    it(`${name}：會友四個、組長以上五個，個人都在最右`, () => {
      for (const role of [null, "member"]) {
        run(role);
        expect(labels(selector, { visibleOnly: true }), String(role)).toEqual(["首頁", "讀經", "計畫", "個人"]);
      }
      for (const role of ["group_leader", "zone_leader", "great_zone_leader", "pastor", "admin"]) {
        run(role);
        expect(labels(selector, { visibleOnly: true }), role).toEqual(["首頁", "讀經", "計畫", "牧養", "個人"]);
      }
      run("member"); // 身分被收回
      expect(labels(selector, { visibleOnly: true })).not.toContain("牧養");
    });

    it(`${name}：離線時不顯示牧養，恢復連線後回來`, () => {
      run("group_leader", true);
      expect(labels(selector, { visibleOnly: true })).toEqual(["首頁", "讀經", "計畫", "個人"]);
      run("group_leader", false);
      expect(labels(selector, { visibleOnly: true })).toEqual(["首頁", "讀經", "計畫", "牧養", "個人"]);
    });
  }

  it("恢復連線時先清掉離線旗標，再套用身分更新分頁", () => {
    const db = readFileSync("js/db.js", "utf8");
    const cleared = db.indexOf("state.offlineMode = false;");
    expect(cleared).toBeGreaterThan(-1);
    expect(db.slice(cleared, db.indexOf("this.setOfflineNavLock(false);", cleared))).toContain("this.applyNlcProfile(payload.profile");
  });

  it("顯示判斷只有 utils.js 一份，標題跟著改名", () => {
    expect(readFileSync("js/modules/profile.js", "utf8")).not.toContain("function updateAdminNavVisibility");
    expect(state).toContain('"admin-view": "牧養"');
  });
});

// #766：個人頁以前會用「只有關心提醒」的數量蓋掉鈴鐺的合計未讀數。
describe("打開個人頁不動鈴鐺未讀數（#766）", () => {
  it("已登入、鈴鐺有合計未讀時打開個人頁，數字不變，也不另外抓關心提醒", async () => {
    document.body.innerHTML = new DOMParser().parseFromString(html, "text/html").body.innerHTML;
    const bell = document.getElementById("notification-bell-badge");
    bell.hidden = false;
    bell.textContent = "5";
    window.updateCareReminderBadge = vi.fn(list => { bell.textContent = String(list.length); });
    const fetchCareReminders = vi.fn(async () => ({ data: [], error: null }));
    vi.stubGlobal("state", { currentUser: { id: "u1", name: "測試" }, offlineMode: false });
    vi.stubGlobal("db", {
      fetchCareReminders,
      fetchMyCommentaryReviews: vi.fn(async () => ({ data: [], error: null })),
      getMyConsoleViewerStatus: vi.fn(async () => ({ success: true, isViewer: false }))
    });
    vi.stubGlobal("getUserRoleCode", () => "member");
    await renderProfileView();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(bell.textContent).toBe("5");
    expect(window.updateCareReminderBadge).not.toHaveBeenCalled();
    expect(fetchCareReminders).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
