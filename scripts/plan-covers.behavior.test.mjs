// @vitest-environment jsdom
// #804 插畫封面：封面檔、離線預快取、「我的計畫」清單、首頁失效照片。
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PERSONAL_PLAN_TEMPLATES } from "../js/data/personal-plan-templates.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = path => readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n");
const css = read("index.css");
const DEAD = ["photo-1470252649358-96f5e5047118", "photo-1472214222541-d510753a4907"];
const photo = id => `https://images.unsplash.com/${id}?auto=format&fit=crop&w=800&q=80`;

let getPlanCoverHtml;
let home;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "requestAnimationFrame"] });
  document.body.innerHTML = "";
  localStorage.setItem("verse_card_bg", photo(DEAD[0]));
  localStorage.setItem("daily_verse_bg", photo(DEAD[1]));
  localStorage.setItem("daily_blessing_bg", photo("photo-1507525428034-b723cf961d3e"));
  globalThis.state = { currentUser: {}, activePlans: [], globalPlans: [], readingLogs: [], readerState: {} };
  globalThis.appRouter = { switchTab: vi.fn(), currentTab: "dashboard-view" };
  await import("../js/copy/zh-Hant.js");
  await import("../js/data/bible_data.js");
  await import("../js/data/church_campaign.js");
  await import("../js/utils.js");
  globalThis.CHURCH_PLAN_PRESETS ??= {};
  globalThis.escapeHTML ??= value => String(value);
  home = read("js/modules/home.js");
  await import("../js/modules/home.js");
  ({ getPlanCoverHtml } = await import("../js/modules/plan.js"));
});

afterAll(() => {
  vi.useRealTimers();
  localStorage.clear();
});

const luminance = hex => {
  const full = hex.length === 4 ? hex.replace(/[0-9a-f]/gi, "$&$&") : hex;
  const [r, g, b] = [1, 3, 5].map(i => parseInt(full.slice(i, i + 2), 16) / 255)
    .map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

describe("封面檔", () => {
  it.each(PERSONAL_PLAN_TEMPLATES.map(item => item.id))("%s：有檔案、離線預快取、圖沒載入時書名也看得清楚", id => {
    const path = `assets/plan-covers/${id}.svg`;
    expect(existsSync(join(root, path))).toBe(true);
    expect(read(path)).not.toMatch(/gradient|<script|https?:\/\/(?!www\.w3\.org)/i);
    expect(read("sw.js").match(/const APP_SHELL = \[[\s\S]*?\];/)[0]).toContain(`"/${path}"`);

    const rule = css.match(new RegExp(`\\.plan-cover-art--${id} \\{([^}]*)\\}`))[1];
    expect(rule).toContain(`url("/${path}")`);
    const background = rule.match(/background-color: (#[0-9a-f]+)/i)[1];
    const ink = rule.match(/(?:^|\s)color: (#[0-9a-f]+)/i)[1];
    const [light, dark] = [luminance(background), luminance(ink)].sort((a, b) => b - a);
    expect((light + 0.05) / (dark + 0.05)).toBeGreaterThanOrEqual(4.5);
  });
});

it("書名帶和封面同色的底：字級放大換行時，不會因為疊到圖案而看不清楚", () => {
  expect(css.match(/\.plan-cover-art strong \{([^}]*)\}/)[1]).toContain("background-color: inherit;");
});

describe("「我的計畫」清單", () => {
  it("個人計畫依書卷顯示封面；不固定日期的計畫只有 target_books 也可以", () => {
    expect(getPlanCoverHtml({ isPersonal: true, name: "隨便取", target_books: ["約翰福音"] })).toContain("plan-cover-art--john");
    expect(getPlanCoverHtml({ isPersonal: true, name: "隨便取", targetBooks: ["創世記"] })).toContain("plan-cover-art--pentateuch");
    expect(getPlanCoverHtml({ isPersonal: true, name: "約翰福音" })).toContain("plan-cover-art--new-testament");
  });

  it("教會計畫維持原樣", () => {
    const html = getPlanCoverHtml({ name: "箴言共讀", presetKey: "x", target_books: ["箴言"] });
    expect(html).not.toContain("plan-cover-art");
    expect(html).toContain(">箴言</div>");
  });
});

describe("首頁失效照片", () => {
  it("圖池維持 30 張、不重複、沒有失效的兩張", () => {
    const pool = home.match(/const CURATED_IMAGE_POOL = \[([\s\S]*?)\];/)[1].match(/https:[^"]+/g);
    expect(new Set(pool).size).toBe(30);
    for (const id of DEAD) expect(pool.join()).not.toContain(id);
  });

  it("已經存在手機裡的失效網址換成新照片，其他背景不動", () => {
    const pool = home.match(/const CURATED_IMAGE_POOL = \[([\s\S]*?)\];/)[1].match(/https:[^"]+/g);
    expect(localStorage.getItem("verse_card_bg")).toBe(pool[3]);
    expect(localStorage.getItem("daily_verse_bg")).toBe(pool[9]);
    expect(localStorage.getItem("daily_blessing_bg")).toBe(photo("photo-1507525428034-b723cf961d3e"));
  });
});
