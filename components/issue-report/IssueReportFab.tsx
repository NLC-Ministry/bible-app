// components/issue-report/IssueReportFab.tsx
import React from "react";
import { SupportFab } from "./SupportFab.tsx";
import { ReportDrawer } from "./ReportDrawer.tsx";
import { initOfflineReportSync, ThreadPipeline } from "./IssueReportBlocks.ts";

const FAB_MODE_KEY = "issue_report_fab_mode";

function detectIsAdmin(): boolean {
  try {
    const state = (window as any).state;
    const u = state?.currentUser;
    const role = (window as any).getUserRoleCode?.(u) || u?.role_definition?.code || "member";
    return role === "admin";
  } catch (_e) {
    return false;
  }
}

interface OpenReport {
  tab?: "auto" | "form" | "my-reports";
}

interface IssueReportFabProps {
  initialOpen?: OpenReport;
  initialUnreadCount?: number;
  onReady?: (open: (detail: OpenReport) => Promise<void>) => void;
}

export const IssueReportFab: React.FC<IssueReportFabProps> = ({ initialOpen, initialUnreadCount = 0, onReady }) => {
  const [isOpen, setIsOpen] = React.useState(false);
  const [defaultTab, setDefaultTab] = React.useState<"form" | "my-reports">("form");
  const [unreadReplyCount, setUnreadReplyCount] = React.useState(initialUnreadCount);
  const prevUnread = React.useRef(initialUnreadCount);
  const unreadAccountId = React.useRef((window as any).state?.currentUser?.id);
  const unreadRequest = React.useRef(0);
  const openRequest = React.useRef(0);
  const openingOrOpen = React.useRef(false);

  const [isAdmin, setIsAdmin] = React.useState(detectIsAdmin());
  // 管理員預設「回覆模式」（他們不需要自己回報）；一般會友永遠 user 模式。
  const [mode, setMode] = React.useState<"user" | "admin">(() => {
    if (!detectIsAdmin()) return "user";
    try {
      const saved = localStorage.getItem(FAB_MODE_KEY);
      return saved === "user" ? "user" : "admin";
    } catch (_e) {
      return "admin";
    }
  });
  const effectiveMode: "user" | "admin" = isAdmin ? mode : "user";
  const reportMode = React.useRef({ isAdmin, effectiveMode });
  React.useLayoutEffect(() => {
    reportMode.current = { isAdmin, effectiveMode };
  }, [isAdmin, effectiveMode]);

  const setModePersisted = React.useCallback((next: "user" | "admin") => {
    setMode(next);
    try { localStorage.setItem(FAB_MODE_KEY, next); } catch (_e) { /* noop */ }
  }, []);

  const refreshUnreadCount = React.useCallback(async () => {
    const gate = document.getElementById("login-gate");
    if (gate && !gate.classList.contains("hidden")) return;
    const app = window as any;
    const userId = app.state?.currentUser?.id;
    if (userId !== unreadAccountId.current) {
      unreadAccountId.current = userId;
      prevUnread.current = 0;
      setUnreadReplyCount(0);
    }
    const request = ++unreadRequest.current;
    try {
      const summary = await app.db?.fetchIssueThreadUnread();
      if (!summary || summary.error || request !== unreadRequest.current || userId !== app.state?.currentUser?.id
        || (gate && !gate.classList.contains("hidden"))) return;
      const { total } = summary;
      setUnreadReplyCount(total);
      if (total > prevUnread.current && !openingOrOpen.current) {
        app.showToast?.(
          detectIsAdmin() ? "有回報等你回覆，點右下角泡泡查看" : "你的回報有新回覆，點右下角泡泡查看"
        );
      }
      prevUnread.current = total;
    } catch (_) { /* keep the last successful count */ }
  }, []);

  React.useEffect(() => {
    initOfflineReportSync();
  }, []);

  // Role can resolve after mount (auth/session sync). Re-check for a while.
  React.useEffect(() => {
    if (isAdmin) return;
    let n = 0;
    const iv = window.setInterval(() => {
      n += 1;
      if (detectIsAdmin()) {
        setIsAdmin(true);
        try {
          const saved = localStorage.getItem(FAB_MODE_KEY);
          setMode(saved === "user" ? "user" : "admin");
        } catch (_e) { setMode("admin"); }
        window.clearInterval(iv);
      } else if (n > 20) {
        window.clearInterval(iv);
      }
    }, 1500);
    return () => window.clearInterval(iv);
  }, [isAdmin]);

  const open = React.useCallback(async ({ tab = "my-reports" }: OpenReport) => {
    const request = ++openRequest.current;
    openingOrOpen.current = true;
    if (tab === "auto") {
      if (reportMode.current.effectiveMode !== "admin") {
        const reports = await ThreadPipeline.myReports().catch(() => null);
        if (request !== openRequest.current) return;
        setDefaultTab(reports?.rows?.length || prevUnread.current > 0 ? "my-reports" : "form");
      }
    } else {
      if (tab === "my-reports" && reportMode.current.isAdmin) {
        // 鈴鐺的「你的回報有新回覆」從會友視角開啟。
        setModePersisted("user");
      }
      setDefaultTab(tab);
    }
    setIsOpen(true);
  }, [setModePersisted]);

  React.useEffect(() => {
    if (onReady) onReady(open);
    else if (initialOpen) void open(initialOpen);
    return () => { ++openRequest.current; };
  }, [initialOpen, onReady, open]);

  React.useEffect(() => {
    void refreshUnreadCount();
    window.addEventListener("focus", refreshUnreadCount);
    window.addEventListener("app:shell-shown", refreshUnreadCount);
    const iv = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshUnreadCount();
    }, 60000);
    return () => {
      ++unreadRequest.current;
      window.removeEventListener("focus", refreshUnreadCount);
      window.removeEventListener("app:shell-shown", refreshUnreadCount);
      window.clearInterval(iv);
    };
  }, [refreshUnreadCount]);

  return (
    <>
      <SupportFab
        isOpen={isOpen}
        unreadReplyCount={unreadReplyCount}
        onClick={() => { void open({ tab: "auto" }); }}
      />
      <ReportDrawer
        isOpen={isOpen}
        onClose={() => {
          ++openRequest.current;
          openingOrOpen.current = false;
          setIsOpen(false);
        }}
        defaultTab={defaultTab}
        onReportsViewed={refreshUnreadCount}
        mode={effectiveMode}
        canToggleMode={isAdmin}
        onToggleMode={setModePersisted}
      />
    </>
  );
};
