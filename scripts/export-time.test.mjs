// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  formatTaiwanDate,
  formatTaiwanDateTime,
  formatTaiwanExportDateTime,
  formatTaiwanExportTimeFirst,
  formatTaiwanTimeFirst,
  prependTaiwanExportTime
} from "../js/modules/export-time.mjs";
import {
  convertAdminRegistrationStatisticsToCSV,
  convertTeamRegistrationStatusToCSV
} from "../js/modules/admin.js";

const exportedAt = new Date("2026-08-11T16:05:06Z");
const expectedFirstRow = '"匯出時間（台灣時間）","​2026-08-12 00:05"';

describe("Taiwan time in exported files", () => {
  it("formats timestamps and filename dates in Asia/Taipei across the UTC date boundary", () => {
    expect(formatTaiwanDateTime(exportedAt)).toBe("2026-08-12 00:05:06");
    expect(formatTaiwanExportDateTime(exportedAt)).toBe("\u200B2026-08-12 00:05");
    expect(formatTaiwanDate(exportedAt)).toBe("2026-08-12");
    expect(formatTaiwanDate("2026-08-12")).toBe("2026-08-12");
  });

  it("大測驗匯出用時間在前、四位數年份，空值和壞資料都是空白（#814）", () => {
    expect(formatTaiwanTimeFirst("2026-12-27T13:06:06.300327+00:00")).toBe("21:06:06  2026/12/27");
    expect(formatTaiwanTimeFirst("2026-12-26T17:06:10.268511+00:00")).toBe("01:06:10  2026/12/27");
    expect(formatTaiwanTimeFirst("2026-12-31T16:00:00Z")).toBe("00:00:00  2027/01/01");
    expect(formatTaiwanExportTimeFirst("2026-12-27T13:06:06Z")).toBe("\u200B21:06:06  2026/12/27");
    for (const empty of [null, undefined, "", "not-a-date"]) {
      expect(formatTaiwanTimeFirst(empty)).toBe("");
      expect(formatTaiwanExportTimeFirst(empty)).toBe("");
    }
  });

  it("prepends export time as the first CSV row", () => {
    expect(prependTaiwanExportTime("欄位\n資料", exportedAt).split("\n")[0]).toBe(expectedFirstRow);
  });

  it("adds the same first row to registration-statistics and team exports", () => {
    const registrationCsv = convertAdminRegistrationStatisticsToCSV({
      greatRegions: [],
      pastoralZones: [],
      summary: {}
    }, exportedAt);
    const teamCsv = convertTeamRegistrationStatusToCSV([{
      plan: { name: "測試計畫", startDate: "2026-08-12", endDate: "2026-08-13" },
      teams: [{
        name: "測試隊",
        status: "forming",
        memberCount: 1,
        members: [{ name: "隊長", role: "captain", pastoralZone: "第一牧區" }]
      }]
    }], 3, exportedAt);

    expect(registrationCsv.split("\n")[0]).toBe(expectedFirstRow);
    expect(teamCsv.split("\n")[0]).toBe(expectedFirstRow);
  });
});
