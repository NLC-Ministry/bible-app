// 大測驗統計的「成績」區塊（#794）：大區／牧區／小組／名單一次一張、點單位直接看名單、搜尋、顯示更多。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";

let dom;
let exam;
let host;
let papersRoster;
let bannerPaperId;

const person = (name, greatRegion, pastoralZone, smallGroup, extra = {}) => ({
  name, greatRegion, pastoralZone, smallGroup, status: "graded", totalScore: 80, firstRoundDone: true, ...extra
});
const orgRoster = () => [
  person("甲一", "甲大區", "同名牧區", "A 組"),
  person("甲二", "甲大區", "同名牧區", "B 組"),
  person("甲三", "甲大區", null, ""),
  person("丙一", "丙大區", "同名牧區", "A 組"),
  person("丙二", "丙大區", "丙牧區", "C 組", { firstRoundDone: false }),
  person("無區", "", "", null),
  person("丁一", "丙大區", "丁牧區", null)
];
// 照 exam_get_stats 的分組方式：空值換成標籤；同名牧區在不同大區時，小組表會各有一列
const units = (rows) => {
  const group = (key) => [...rows.reduce((map, r) => {
    const k = JSON.stringify(key(r));
    return map.set(k, (map.get(k) || 0) + 1);
  }, new Map())].map(([k, count]) => ({ ...JSON.parse(k), count, graded: count, avgTotal: 80 }));
  const region = (r) => r.greatRegion || "（未分區）";
  const zone = (r) => r.pastoralZone || "（未分牧區）";
  return {
    byRegion: group((r) => ({ name: region(r) })),
    byZone: group((r) => ({ region: region(r), name: zone(r) })),
    byGroup: group((r) => ({ _region: region(r), zone: zone(r), name: r.smallGroup || "（未分組）" }))
  };
};
const stats = (paperId, opts = {}) => {
  const roster = papersRoster[paperId];
  return {
    success: true,
    data: {
      scope: "all", prVisible: false, readingBook: opts.readingBook || null, requireFirstRound: opts.requireFirstRound === true,
      paper: { title: "聖經速讀測驗_創世紀", status: "closed", linkedPlanId: "plan" },
      overall: { submitted: roster.length }, byQuestion: [],
      byTeamSize: [{ label: "3 人團隊", count: 1, graded: 1, avgTotal: 80 }],
      teamRanking: [{ division: 3, rank: 1, name: "一隊", completed: 1, teamTotal: 80, avgTotal: 26.7 }],
      ...units(opts.requireFirstRound ? roster.filter((r) => r.firstRoundDone) : roster),
      roster
    }
  };
};

const $ = (selector) => host.querySelector(selector);
const openPanel = async (paperId = "p1") => { bannerPaperId = paperId; await exam.renderExamStatsPanel(host); };
const visiblePanes = () => [...host.querySelectorAll("[data-exam-score-pane]")].filter((p) => !p.hidden).map((p) => p.dataset.examScorePane);
const activeTab = () => [...host.querySelectorAll("[data-exam-score-tab]")].filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.textContent);
const tab = (id) => $(`[data-exam-score-tab="${id}"]`).click();
const names = () => [...host.querySelectorAll("[data-exam-roster-list] tbody tr")].map((tr) => tr.cells[0].textContent);
const unitRow = (level, ...cells) => [...host.querySelectorAll(`[data-exam-unit="${level}"]`)]
  .find((tr) => cells.every((text, i) => tr.cells[i].textContent === text));
const type = (value, init) => {
  const input = $("[data-exam-roster-search]");
  input.value = value;
  input.dispatchEvent(new dom.window.InputEvent("input", { bubbles: true, ...init }));
};

beforeEach(async () => {
  vi.resetModules();
  dom = new JSDOM(`<!doctype html><body><div id="host"></div></body>`, { url: "https://example.test" });
  host = dom.window.document.getElementById("host");
  papersRoster = { p1: orgRoster(), p2: orgRoster() };
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("localStorage", dom.window.localStorage);
  vi.stubGlobal("state", { currentUser: { role: "admin" }, globalPlans: [] });
  vi.stubGlobal("escapeHTML", (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;"));
  vi.stubGlobal("hydrateIcons", () => {});
  dom.window.BIBLE_BOOKS = [{ name: "創世記", chapters: 50 }];
  vi.stubGlobal("db", {
    getFeatureSetting: vi.fn(async () => ({ enabled: true, error: null })),
    getExamHomeBanner: vi.fn(async () => ({ data: { paperId: bannerPaperId, title: "大測驗" } })),
    getExamStats: vi.fn(async (paperId, opts) => stats(paperId, opts)),
    exportExamAnswers: vi.fn()
  });
  exam = await import("../js/modules/exam.js");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  dom.window.close();
});

describe("成績區塊：一次一張表", () => {
  it("緊接在數字方塊下面，四個切換鈕一次只顯示一張，切換不重新載入", async () => {
    await openPanel();
    expect($(".exam-stats__tiles").nextElementSibling).toBe($("[data-exam-scores]"));
    expect([...host.querySelectorAll("[data-exam-score-tab]")].map((b) => b.textContent)).toEqual(["大區", "牧區", "小組", "名單"]);
    expect(visiblePanes()).toEqual(["region"]);
    const calls = db.getExamStats.mock.calls.length;
    for (const [id, label] of [["zone", "牧區"], ["group", "小組"], ["roster", "名單"], ["region", "大區"]]) {
      tab(id);
      expect(visiblePanes()).toEqual([id]);
      expect(activeTab()).toEqual([label]);
    }
    expect(db.getExamStats).toHaveBeenCalledTimes(calls);
  });

  it("組隊規模、團隊排行、逐題正確率預設收合；每張表都包在可左右捲的容器裡", async () => {
    await openPanel();
    const sections = [...host.querySelectorAll("details")];
    expect(sections.map((d) => d.querySelector("summary").textContent)).toEqual([
      "組隊規模", "3 人隊排行（1 隊）", "6 人隊排行（0 隊）", "逐題正確率（自動計分題）"
    ]);
    expect(sections.some((d) => d.open)).toBe(false);
    for (const table of host.querySelectorAll("table")) expect(table.parentElement.className).toBe("exam-stats__scroll");
  });
});

describe("點單位直接看名單", () => {
  it.each([
    ["region", ["甲大區"], "甲大區", ["甲一", "甲二", "甲三"]],
    ["region", ["（未分區）"], "（未分區）", ["無區"]],
    ["zone", ["丙大區", "同名牧區"], "丙大區 › 同名牧區", ["丙一"]],
    ["zone", ["甲大區", "（未分牧區）"], "甲大區 › （未分牧區）", ["甲三"]],
    ["group", ["同名牧區", "B 組"], "同名牧區 › B 組", ["甲二"]],
    ["group", ["丙牧區", "C 組"], "丙牧區 › C 組", ["丙二"]],
    ["group", ["丁牧區", "（未分組）"], "丁牧區 › （未分組）", ["丁一"]]
  ])("%s %j", async (level, cells, label, expected) => {
    await openPanel();
    tab(level);
    unitRow(level, ...cells).cells[0].click();
    expect(visiblePanes()).toEqual(["roster"]);
    expect(names()).toEqual(expected);
    expect($("[data-exam-scope-clear]").textContent).toBe(label);
    expect($("[data-exam-roster-count]").textContent).toBe(`符合 ${expected.length} 人（名單共 7 人）`);
    expect(dom.window.document.activeElement).toBe($("[data-exam-scope-clear]"));

    // Safari 點按鈕不會讓它取得焦點：先移開，確認清除後仍會移到人數那行
    $("[data-exam-roster-search]").focus();
    $("[data-exam-scope-clear]").click();
    expect(names()).toHaveLength(7);
    expect($("[data-exam-scope-clear]").hidden).toBe(true);
    expect(dom.window.document.activeElement).toBe($("[data-exam-roster-count]"));
  });

  it("清掉範圍時搜尋字留著，改在全部的人裡找", async () => {
    await openPanel();
    unitRow("region", "甲大區").click();
    type("一");
    expect(names()).toEqual(["甲一"]);
    $("[data-exam-scope-clear]").click();
    expect($("[data-exam-roster-search]").value).toBe("一");
    expect(names()).toEqual(["甲一", "丙一", "丁一"]);
  });

  it("名稱是按鈕（鍵盤也能按），點了只看那個單位，並清掉上一次的搜尋字", async () => {
    await openPanel();
    tab("roster");
    type("丙");
    tab("region");
    unitRow("region", "甲大區").querySelector("button").click();
    expect($("[data-exam-roster-search]").value).toBe("");
    expect(names()).toEqual(["甲一", "甲二", "甲三"]);
  });

  it("不同大區有同名牧區＋小組：一起列出並說明，其他小組不顯示說明", async () => {
    await openPanel();
    tab("group");
    unitRow("group", "同名牧區", "A 組").click();
    expect(names()).toEqual(["甲一", "丙一"]);
    expect($("[data-exam-scope-note]").textContent).toBe("表上有 2 列同名的小組，這裡一起列出。");
    tab("group");
    unitRow("group", "同名牧區", "B 組").click();
    expect($("[data-exam-scope-note]").hidden).toBe(true);
  });
});

describe("名單搜尋與顯示更多", () => {
  beforeEach(() => {
    papersRoster.p1 = Array.from({ length: 120 }, (_, i) => person(`會友${String(i + 1).padStart(3, "0")}`, "甲大區", "乙牧區", "A 組"));
  });

  it("先 50 人，每按一次多 50，最後一批按鈕收起來", async () => {
    await openPanel();
    tab("roster");
    const more = $("[data-exam-roster-more]");
    expect(names()).toHaveLength(50);
    expect(more.textContent).toBe("顯示更多（還有 70 人）");
    more.click();
    expect(names()).toHaveLength(100);
    more.click();
    expect(names()).toHaveLength(120);
    expect(more.hidden).toBe(true);
    expect(dom.window.document.activeElement).toBe($("[data-exam-roster-count]"));
  });

  it("搜得到第 50 位以後的人；沒有符合時說一句話；清空回到前 50 人", async () => {
    await openPanel();
    tab("roster");
    const input = $("[data-exam-roster-search]");
    type(" 會友117 ");
    expect(names()).toEqual(["會友117"]);
    type("沒這個人");
    expect($("[data-exam-roster-list]").textContent).toBe("沒有符合的人。");
    type("");
    expect(names()).toHaveLength(50);
    expect($("[data-exam-roster-search]")).toBe(input);
  });

  it("注音還在選字時不篩，選完字才篩", async () => {
    await openPanel();
    tab("roster");
    type("ㄏㄨㄟ", { isComposing: true });
    expect(names()).toHaveLength(50);
    const input = $("[data-exam-roster-search]");
    input.value = "會友099";
    input.dispatchEvent(new dom.window.Event("compositionend", { bubbles: true }));
    expect(names()).toEqual(["會友099"]);
  });
});

describe("重抓與換試卷", () => {
  const toggleReadGate = async () => {
    const box = $("#exam-stats-readgate");
    box.checked = !box.checked;
    box.dispatchEvent(new dom.window.Event("change"));
    await vi.waitFor(() => expect($("[data-exam-scores]")).not.toBeNull());
  };

  it("切「只統計讀完的人」：切換鈕、範圍、搜尋字都還在；沒讀完的人仍在名單，標「不計入」", async () => {
    await openPanel();
    tab("zone");
    unitRow("zone", "丙大區", "丙牧區").click();
    type("丙");
    await toggleReadGate();
    expect(db.getExamStats.mock.calls.at(-1)[1].requireFirstRound).toBe(true);
    expect(unitRow("zone", "丙大區", "丙牧區")).toBeUndefined();
    expect(visiblePanes()).toEqual(["roster"]);
    expect($("[data-exam-scope-clear]").textContent).toBe("丙大區 › 丙牧區");
    expect($("[data-exam-roster-search]").value).toBe("丙");
    expect(names()).toEqual(["丙二"]);
    expect($("[data-exam-roster-list]").textContent).toContain("未讀完・不計入");
  });

  it("換試卷就回到大區、沒有範圍和搜尋字", async () => {
    await openPanel("p1");
    unitRow("region", "甲大區").click();
    type("甲一");
    await openPanel("p2");
    expect(visiblePanes()).toEqual(["region"]);
    expect($("[data-exam-scope-clear]").hidden).toBe(true);
    expect($("[data-exam-roster-search]").value).toBe("");
    expect(names()).toHaveLength(7);
  });

  it("等資料時畫面已經換成別的，晚到的統計不會蓋回去", async () => {
    await openPanel();
    let finish;
    db.getExamStats.mockImplementation((paperId, opts) => new Promise((resolve) => { finish = () => resolve(stats(paperId, opts)); }));
    const panel = $("[data-exam-stats]");
    $("#exam-stats-readgate").click();
    panel.innerHTML = "<p>批改清單</p>";
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(panel.textContent).toBe("批改清單");
  });
});

describe("匯出", () => {
  it("分數 CSV 是全部的人，不受範圍和搜尋影響", async () => {
    await openPanel();
    unitRow("region", "丙大區").click();
    type("丙一");
    let blob;
    vi.stubGlobal("URL", { createObjectURL: (b) => { blob = b; return "blob:x"; }, revokeObjectURL: () => {} });
    dom.window.HTMLAnchorElement.prototype.click = () => {};
    $("#exam-stats-csv").click();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const rows = new TextDecoder().decode(bytes).split("\r\n");
    expect(rows[0]).toBe("姓名,大區,牧區,小組,組隊,狀態,自動,簡答,總分,送出時間,作答時間（秒）,讀完《創世記》");
    expect(rows.slice(1).map((line) => line.split(",")[0].replace(/"/g, ""))).toEqual(["甲一", "甲二", "甲三", "丙一", "丙二", "無區", "丁一"]);
  });

  describe("牧區成績 CSV（#817）", () => {
    let blob;
    let filename;
    beforeEach(() => {
      vi.stubGlobal("URL", { createObjectURL: (b) => { blob = b; return "blob:x"; }, revokeObjectURL: () => {} });
      dom.window.HTMLAnchorElement.prototype.click = function () { filename = this.download; };
    });
    const exportZones = async () => {
      $("#exam-zone-csv").click();
      const bytes = new Uint8Array(await blob.arrayBuffer());
      expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      return new TextDecoder().decode(bytes).split("\r\n").map((line) => line.replace(/"/g, ""));
    };
    const shownRows = () => [...host.querySelectorAll('[data-exam-unit="zone"]')]
      .map((tr) => [...tr.cells].map((cell) => cell.textContent).join(","));

    it("一個牧區一列，內容和順序跟畫面一樣；按下後留在牧區分頁", async () => {
      await openPanel();
      tab("zone");
      const rows = await exportZones();
      expect(rows[0]).toBe("大區,牧區,作答,已批,平均總分");
      expect(rows.slice(1)).toEqual(shownRows());
      expect(rows).toContain("甲大區,（未分牧區）,1,1,80");
      expect(filename).toBe("exam_聖經速讀測驗_創世紀_牧區成績.csv");
      expect(visiblePanes()).toEqual(["zone"]);
    });

    it("看得到 PR 才有 PR 欄，沒有數值留空白", async () => {
      db.getExamStats.mockImplementation(async (paperId, opts) => {
        const res = stats(paperId, opts);
        res.data.prVisible = true;
        res.data.byZone = [
          { region: "甲大區", name: "一牧區", count: 3, graded: 2, avgTotal: 71.5, pr: 60 },
          { region: "甲大區", name: "二牧區", count: 1, graded: 0, avgTotal: null, pr: null }
        ];
        return res;
      });
      await openPanel();
      expect(await exportZones()).toEqual(["大區,牧區,作答,已批,平均總分,PR", "甲大區,一牧區,3,2,71.5,60", "甲大區,二牧區,1,0,,"]);
    });

    it("牧區名稱有逗號、引號時照樣是一格", async () => {
      papersRoster.p1 = [person("甲一", "甲大區", '東,"西"牧區', "組")];
      await openPanel();
      $("#exam-zone-csv").click();
      expect((await blob.text()).split("\r\n")[1]).toBe('"甲大區","東,""西""牧區","1","1","80"');
    });

    it("只統計讀完的人：匯出篩選後的數字，檔名註明", async () => {
      db.getExamStats.mockImplementation(async (paperId, opts) => {
        const res = stats(paperId, opts);
        res.data.byZone = opts.requireFirstRound
          ? [{ region: "甲大區", name: "一牧區", count: 1, graded: 1, avgTotal: 90 }]
          : [{ region: "甲大區", name: "一牧區", count: 2, graded: 2, avgTotal: 70 }, { region: "丙大區", name: "丙牧區", count: 1, graded: 1, avgTotal: 50 }];
        return res;
      });
      await openPanel();
      expect((await exportZones()).slice(1)).toEqual(["甲大區,一牧區,2,2,70", "丙大區,丙牧區,1,1,50"]);
      tab("zone");
      $("#exam-stats-readgate").click();
      await vi.waitFor(() => expect($("#exam-stats-readgate")?.checked).toBe(true));
      expect((await exportZones()).slice(1)).toEqual(["甲大區,一牧區,1,1,90"]);
      expect(filename).toBe("exam_聖經速讀測驗_創世紀_牧區成績_只計讀完.csv");
    });

    it("沒有牧區資料時不顯示按鈕", async () => {
      papersRoster.p1 = [];
      await openPanel();
      expect($("#exam-zone-csv")).toBeNull();
    });
  });

  describe("送出時間是台灣時間、時間在前（#814）", () => {
    const LATE = "2026-12-26T17:06:10.268511+00:00";   // 台灣時間已經是 12/27
    const LATE_TEXT = "01:06:10  2026/12/27";
    const originalTz = process.env.TZ;
    let blob;
    beforeEach(async () => {
      process.env.TZ = "America/New_York";   // 電腦不在台灣時區也要輸出台灣時間
      vi.resetModules();                      // 格式器在模組載入時建立，切換時區後要重新載入
      exam = await import("../js/modules/exam.js");
      blob = null;
      vi.stubGlobal("URL", { createObjectURL: (b) => { blob = b; return "blob:x"; }, revokeObjectURL: () => {} });
      dom.window.HTMLAnchorElement.prototype.click = () => {};
    });
    afterEach(() => {
      if (originalTz === undefined) delete process.env.TZ; else process.env.TZ = originalTz;
    });
    const exported = async (button) => {
      $(button).click();
      await vi.waitFor(() => expect(blob).not.toBeNull());
      return (await blob.text()).split("\r\n");
    };
    const column = (lines, header) => {
      const index = lines[0].replace(/^\uFEFF/, "").split(",").indexOf(header);
      return lines.slice(1).map((line) => line.split(",")[index]);
    };

    it("分數 CSV：沒有送出時間的人留空白", async () => {
      papersRoster.p1 = [person("甲一", "甲大區", "牧區", "組", { submittedAt: LATE }), person("甲二", "甲大區", "牧區", "組", { submittedAt: null })];
      await openPanel();
      expect(column(await exported("#exam-stats-csv"), "送出時間")).toEqual([`"\u200B${LATE_TEXT}"`, '""']);
    });

    it("完整作答 CSV 和簡答文字檔", async () => {
      const answer = (name, submittedAt) => ({
        name, greatRegion: "甲大區", pastoralZone: "牧區", smallGroup: "組", status: "graded", submittedAt,
        section: "shortanswer", position: 1, points: 5, payload: { stem: "題目" }, response: "作答", awardedPoints: 5
      });
      db.exportExamAnswers.mockResolvedValue({ success: true, data: [answer("甲一", LATE), answer("甲二", null)] });
      await openPanel();
      const answers = await exported("#exam-answers-csv");
      expect(answers[0].replace(/^\uFEFF/, "")).toBe("姓名,大區,牧區,小組,狀態,送出時間,大題,題號,配分,作答,正確答案,對錯,得分");
      expect(column(answers, "送出時間")).toEqual([`"\u200B${LATE_TEXT}"`, '""']);

      blob = null;
      const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-31T16:00:05Z"));
      const text = await exported("#exam-short-txt");
      now.mockRestore();
      expect(text[1]).toMatch(/^匯出 00:00:05  2027\/01\/01　/);
      expect(text.filter((line) => line.startsWith("狀態："))).toEqual([`狀態：已批改　送出 ${LATE_TEXT}`, "狀態：已批改　送出 "]);
    });
  });

  it("後台唯讀名單有名單、沒有匯出鈕和匯出說明", async () => {
    const { setResultsReadOnly } = await import("../js/modules/admin-results-readonly.mjs");
    setResultsReadOnly(true);
    await openPanel();
    for (const id of ["exam-stats-csv", "exam-zone-csv", "exam-answers-csv", "exam-short-txt", "exam-teamrank-csv"]) expect($(`#${id}`), id).toBeNull();
    expect(host.textContent).not.toContain("匯出");
    tab("roster");
    expect(names()).toHaveLength(7);
  });
});
