// App → 後台的固定連結（#555）。
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  ADMIN_CONSOLE_SECTION_ROUTES,
  ADMIN_CONSOLE_URL,
  MEMBER_APP_URL,
  adminConsoleBase,
  adminConsoleSectionUrl,
  adminConsoleUserUrl,
  examGradingUrl
} from "../js/admin-console-link.mjs";
import { DEFAULT_ADMIN_ORIGINS, MEMBER_APP_ORIGIN } from "../supabase/functions/admin-api/policy.ts";
import { parseRoute } from "../admin/src/route.ts";
import { LEGACY_SECTION_TABS } from "../js/modules/pastoral-metrics.mjs";
import { createAdminConsoleEntry } from "../js/modules/admin-console-entry.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const ID = "6f1c2d3e-4a5b-4c6d-8e7f-0123456789ab";

describe("adminConsoleUserUrl", () => {
  it("production app links to the production console, everything else to staging", () => {
    expect(adminConsoleBase("bible.newlife.org.tw")).toBe("https://bible-speed-reading-admin.vercel.app");
    expect(adminConsoleBase("bible-speed-reading-staging.vercel.app")).toBe("https://bible-speed-reading-admin-staging.vercel.app");
    expect(adminConsoleBase("localhost")).toBe("https://bible-speed-reading-admin-staging.vercel.app");
  });

  it("opens the person directly with the view reason", () => {
    expect(adminConsoleUserUrl(ID.toUpperCase(), { reason: "因回報 abc", hostname: "bible.newlife.org.tw" }))
      .toBe(`https://bible-speed-reading-admin.vercel.app/#/people/user/${ID}?${new URLSearchParams({ reason: "因回報 abc" })}`);
    expect(adminConsoleUserUrl(ID, { hostname: "localhost" })).toBe(`https://bible-speed-reading-admin-staging.vercel.app/#/people/user/${ID}`);
  });

  it("returns null for anything that is not a user id", () => {
    expect(adminConsoleUserUrl(undefined)).toBeNull();
    expect(adminConsoleUserUrl("../evil")).toBeNull();
  });

  it("uses the same console URLs admin-api allows (CORS)", () => {
    expect(Object.values(ADMIN_CONSOLE_URL).sort()).toEqual([...DEFAULT_ADMIN_ORIGINS].sort());
  });
});

describe("legacy report management links each reporter to the console", () => {
  it("the admin report list returns the reporter id (migration) and the table renders the link", () => {
    const migration = readFileSync(join(root, "supabase", "migrations", "20261011113737_issue_admin_list_reporter_id.sql"), "utf8");
    expect(migration).toMatch(/'reporter', CASE WHEN p\.id IS NULL THEN NULL ELSE jsonb_build_object\(\s*'id', p\.id,/);
    expect(migration).toContain("REVOKE ALL ON FUNCTION public.issue_admin_thread_list(text, integer, integer, uuid) FROM PUBLIC, anon, authenticated;");
    const view = readFileSync(join(root, "components", "issue-report", "AdminReportView.tsx"), "utf8");
    expect(view).toContain("id: row.reporter.id");
    const table = readFileSync(join(root, "components", "issue-report", "AdminReportTable.tsx"), "utf8");
    expect(table).toContain("adminConsoleUserUrl(report.profiles?.id");
    expect(table).toContain('rel="noopener noreferrer"');
    expect(table).toContain("在後台查看此使用者");
  });
});

// #551：系統管理功能只在後台。舊的 App 管理分頁網址（#/admin/<區塊>）要嘛導到後台那一區，
// 要嘛對到 App 管理分頁（組長用）的某個分頁，兩邊不重疊、不漏。
describe("old #/admin/<section> links after the 管理 tab split (#551)", () => {
  const adminJs = readFileSync(join(root, "js", "modules", "admin.js"), "utf8");
  const oldSections = [...adminJs.matchAll(/\{ id: '([a-z-]+)',\s+group:/g)].map((m) => m[1]);

  it("every old section either opens in the console or maps to a leader tab, never both", () => {
    expect(oldSections.length).toBeGreaterThan(10);
    for (const id of oldSections) {
      const console = Object.hasOwn(ADMIN_CONSOLE_SECTION_ROUTES, id);
      const leader = Object.hasOwn(LEGACY_SECTION_TABS, id);
      expect(console !== leader, id).toBe(true);
    }
  });

  it("each console target is a real console page, not its not-found fallback", () => {
    for (const [id, hash] of Object.entries(ADMIN_CONSOLE_SECTION_ROUTES)) {
      expect(parseRoute(hash).view, id).not.toBe("not_found");
    }
    expect(parseRoute(ADMIN_CONSOLE_SECTION_ROUTES["lightning-quiz"])).toEqual({ view: "legacy", area: "quiz", section: "lightning-quiz" }); // #619：測驗區
    expect(parseRoute(ADMIN_CONSOLE_SECTION_ROUTES.settings)).toEqual({ view: "legacy", area: "system", section: "settings" });
    expect(parseRoute(ADMIN_CONSOLE_SECTION_ROUTES.permissions)).toMatchObject({ view: "people", tab: "scopes" });
  });

  it("builds the URL on the right console, and nothing for leader sections", () => {
    // #565：計畫管理在後台計畫區的「計畫設定」
    expect(adminConsoleSectionUrl("plans", { hostname: "bible.newlife.org.tw" })).toBe("https://bible-speed-reading-admin.vercel.app/#/plans/settings");
    expect(parseRoute(ADMIN_CONSOLE_SECTION_ROUTES.plans)).toEqual({ view: "legacy", area: "plans", section: "plans" });
    expect(adminConsoleSectionUrl("reports", { hostname: "localhost" })).toBe("https://bible-speed-reading-admin-staging.vercel.app/#/support");
    expect(adminConsoleSectionUrl("teams", { hostname: "localhost" })).toBeNull();
    expect(adminConsoleSectionUrl("__proto__", { hostname: "localhost" })).toBeNull();
    expect(adminConsoleSectionUrl(undefined, { hostname: "localhost" })).toBeNull();
  });
});

describe("個人頁「開啟管理後台」 (#551)", () => {
  const html = readFileSync(join(root, "index.html"), "utf8");
  const profile = readFileSync(join(root, "js", "modules", "profile.js"), "utf8");

  it("is one hidden row that opens the console in a new tab", () => {
    const start = html.indexOf('id="profile-admin-console-entry"');
    expect(start).toBeGreaterThan(-1);
    expect(html.slice(html.lastIndexOf("<", start), start)).toMatch(/hidden/);
    const entry = html.slice(html.indexOf('id="profile-admin-console-entry"') - 200, html.indexOf('id="profile-admin-console-entry"') + 200);
    expect(entry).toContain('target="_blank"');
    expect(entry).toContain('rel="noopener"');
  });

  it("system administrators and people on the read-only list (#753) get it, pointing at this environment's console", () => {
    const start = profile.indexOf("const adminConsoleEntry = createAdminConsoleEntry(");
    const body = profile.slice(start, profile.indexOf("export async function renderProfileView", start));
    expect(body).toMatch(/=== ["']admin["']/);
    expect(body).toContain("db.getMyConsoleViewerStatus()");
    expect(body).toContain("adminConsoleBase(");
    expect(profile).toContain("renderAdminConsoleEntry();");
  });
});

describe("createAdminConsoleEntry (#753)", () => {
  const setup = ({ user = { id: "u1" }, admin = false, results = [] } = {}) => {
    let current = user;
    let clock = 1_000;
    const shown = [];
    const fetchViewerStatus = vi.fn(async () => results.shift() ?? { success: false, isViewer: false });
    const entry = createAdminConsoleEntry({
      getUser: () => current,
      isAdmin: () => admin,
      fetchViewerStatus,
      setVisible: visible => shown.push(visible),
      now: () => clock
    });
    return {
      entry, shown, fetchViewerStatus,
      switchUser: next => { current = next; },
      advance: ms => { clock += ms; }
    };
  };

  it("system administrators see it without asking the server", async () => {
    const t = setup({ admin: true });
    expect(await t.entry.refresh()).toBe(true);
    expect(t.shown).toEqual([true]);
    expect(t.fetchViewerStatus).not.toHaveBeenCalled();
  });

  it("not logged in: hidden, no request", async () => {
    const t = setup({ user: null });
    expect(await t.entry.refresh()).toBe(false);
    expect(t.shown).toEqual([false]);
    expect(t.fetchViewerStatus).not.toHaveBeenCalled();
  });

  it("on the read-only list: shown, and the answer is cached for 5 minutes", async () => {
    const t = setup({ results: [{ success: true, isViewer: true }, { success: true, isViewer: false }] });
    expect(await t.entry.refresh()).toBe(true);
    expect(t.shown).toEqual([false, true]);
    t.advance(60_000);
    expect(await t.entry.refresh()).toBe(true);
    expect(t.fetchViewerStatus).toHaveBeenCalledTimes(1);
    t.advance(5 * 60_000);
    expect(await t.entry.refresh()).toBe(false);
    expect(t.fetchViewerStatus).toHaveBeenCalledTimes(2);
  });

  it("not on the list: hidden", async () => {
    const t = setup({ results: [{ success: true, isViewer: false }] });
    expect(await t.entry.refresh()).toBe(false);
    expect(t.shown).toEqual([false, false]);
  });

  it("a failed check keeps the last known answer and asks again next time", async () => {
    const t = setup({ results: [{ success: true, isViewer: true }, { success: false, isViewer: false }, { success: true, isViewer: true }] });
    await t.entry.refresh();
    t.advance(5 * 60_000);
    expect(await t.entry.refresh()).toBe(true);
    expect(await t.entry.refresh()).toBe(true);
    expect(t.fetchViewerStatus).toHaveBeenCalledTimes(3);
  });

  it("switching account forgets the previous person's answer", async () => {
    const t = setup({ results: [{ success: true, isViewer: true }, { success: false, isViewer: false }] });
    await t.entry.refresh();
    t.switchUser({ id: "u2" });
    expect(await t.entry.refresh()).toBe(false);
    expect(t.shown.slice(-2)).toEqual([false, false]);
  });

  it("an answer that arrives after switching account is ignored", async () => {
    let resolve;
    const t = setup();
    t.fetchViewerStatus.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const pending = t.entry.refresh();
    t.switchUser({ id: "u2" });
    resolve({ success: true, isViewer: true });
    expect(await pending).toBe(false);
    expect(t.shown).toEqual([false]);
  });
});

// #810：批改頁只在會友 App；大測驗管理畫面跑在後台網域，不能用目前的網域組連結。
describe("examGradingUrl", () => {
  it("正式後台（與會友 App 的兩個正式網域）給正式站的批改頁", () => {
    for (const hostname of ["bible-speed-reading-admin.vercel.app", "bible.newlife.org.tw", "bible-speed-reading.vercel.app"]) {
      expect(examGradingUrl(ID, { hostname }), hostname).toBe(`https://bible.newlife.org.tw/grade?paper=${ID}`);
    }
  });

  it("staging 後台、本機都給 staging 會友 App 的批改頁", () => {
    for (const hostname of ["bible-speed-reading-admin-staging.vercel.app", "bible-speed-reading-staging.vercel.app", "localhost", "", undefined]) {
      expect(examGradingUrl(ID, { hostname }), String(hostname)).toBe(`https://bible-speed-reading-staging.vercel.app/grade?paper=${ID}`);
    }
  });

  it("會友 App 網址和 admin-api 用的一致，而且不會是後台網域", () => {
    expect(MEMBER_APP_URL).toEqual({ ...MEMBER_APP_ORIGIN });
    for (const url of Object.values(MEMBER_APP_URL)) expect(Object.values(ADMIN_CONSOLE_URL)).not.toContain(url);
  });

  it("簡答指派畫面用它組連結，不用目前的網域", () => {
    const exam = readFileSync(join(root, "js/modules/exam.js"), "utf8");
    expect(exam).toContain("const gradeLink = examGradingUrl(paperId);");
    expect(exam).not.toMatch(/location\.origin\}\/grade/);
  });
});
