// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssueReportFab } from "../IssueReportFab.tsx";
import { ThreadPipeline } from "../IssueReportBlocks.ts";

vi.mock("../IssueReportBlocks.ts", () => ({
  initOfflineReportSync: vi.fn(),
  ThreadPipeline: { myReports: vi.fn(), unreadSummary: vi.fn() },
}));

vi.mock("../SupportFab.tsx", () => ({
  SupportFab: ({ unreadReplyCount }: { unreadReplyCount: number }) => (
    <output data-badge>{unreadReplyCount}</output>
  ),
}));

vi.mock("../ReportDrawer.tsx", () => ({
  ReportDrawer: ({ defaultTab, isOpen, mode }: { defaultTab: string; isOpen: boolean; mode: string }) => (
    isOpen ? <div role="dialog" data-mode={mode}>{defaultTab}</div> : null
  ),
}));

let root: Root;
let container: HTMLDivElement;
let fetchUnread: ReturnType<typeof vi.fn>;
let toast: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fetchUnread = vi.fn(async () => ({ total: 4, error: null }));
  toast = vi.fn();
  vi.stubGlobal("db", { fetchIssueThreadUnread: fetchUnread });
  vi.stubGlobal("showToast", toast);
  vi.stubGlobal("getUserRoleCode", () => "member");
  vi.mocked(ThreadPipeline.myReports).mockResolvedValue({ success: true, rows: [] });
  vi.mocked(ThreadPipeline.unreadSummary).mockResolvedValue({ total: 4, role: "member" });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  localStorage.clear();
});

describe("issue report React handoff", () => {
  it("seeds the badge and suppresses a repeat toast, even after a failed refresh", async () => {
    await act(async () => root.render(<IssueReportFab initialUnreadCount={4} />));
    expect(container.querySelector("[data-badge]")?.textContent).toBe("4");
    expect(fetchUnread).toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();

    fetchUnread.mockResolvedValueOnce({ total: 0, error: new Error("offline") });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(container.querySelector("[data-badge]")?.textContent).toBe("4");
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(toast).not.toHaveBeenCalled();
  });

  it("keeps a newer explicit tab when an earlier auto request resolves later", async () => {
    type Reports = Awaited<ReturnType<typeof ThreadPipeline.myReports>>;
    let resolveReports!: (result: Reports) => void;
    const reports = new Promise<Reports>(resolve => { resolveReports = resolve; });
    vi.mocked(ThreadPipeline.myReports).mockReturnValue(reports);
    const onReady = vi.fn();
    await act(async () => root.render(
      <IssueReportFab initialOpen={{ tab: "auto" }} onReady={onReady} />,
    ));
    expect(onReady).toHaveBeenCalledOnce();
    const [open] = onReady.mock.calls[0];
    await act(async () => { void open({ tab: "auto" }); });
    await act(async () => { void open({ tab: "my-reports" }); });
    expect(container.querySelector('[role="dialog"]')?.textContent).toBe("my-reports");
    await act(async () => { resolveReports({ success: true, rows: [] }); });
    expect(container.querySelector('[role="dialog"]')?.textContent).toBe("my-reports");
  });

  it("opens the first explicit request and switches an admin to member mode", async () => {
    vi.stubGlobal("getUserRoleCode", () => "admin");
    await act(async () => root.render(<IssueReportFab initialOpen={{ tab: "my-reports" }} />));
    const drawer = container.querySelector('[role="dialog"]');
    expect(drawer?.textContent).toBe("my-reports");
    expect(drawer?.getAttribute("data-mode")).toBe("user");
  });

  it.each([
    { rows: [], tab: "form" },
    { rows: [{ id: "old-report" }], tab: "my-reports" },
  ])("resolves the first FAB click to $tab in saved member mode", async ({ rows, tab }) => {
    vi.stubGlobal("getUserRoleCode", () => "admin");
    localStorage.setItem("issue_report_fab_mode", "user");
    fetchUnread.mockResolvedValue({ total: 0, error: null });
    vi.mocked(ThreadPipeline.myReports).mockResolvedValue({ success: true, rows });

    await act(async () => root.render(<IssueReportFab initialOpen={{ tab: "auto" }} />));
    const drawer = container.querySelector('[role="dialog"]');
    expect(drawer?.textContent).toBe(tab);
    expect(drawer?.getAttribute("data-mode")).toBe("user");
  });
});
