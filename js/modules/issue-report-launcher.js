import { initOfflineReportSync } from "../../components/issue-report/IssueReportBlocks.ts";

export { flushOfflineReports } from "../../components/issue-report/IssueReportBlocks.ts";

export function mountIssueReportLauncher(openIssueReport) {
  const gate = document.getElementById("login-gate");
  const container = document.createElement("div");
  container.id = "issue-report-launcher";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "issue-report-fab fixed z-sheet flex h-14 w-14 items-center justify-center rounded-full border border-border bg-primary text-primary-foreground shadow-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";
  const icon = document.createElement("span");
  const badge = document.createElement("span");
  badge.className = "issue-report-fab-badge absolute flex items-center justify-center rounded-full font-semibold";
  badge.setAttribute("aria-hidden", "true");
  Object.assign(badge.style, {
    top: "-0.25rem",
    right: "-0.25rem",
    minWidth: "1.25rem",
    height: "1.25rem",
    padding: "0 0.3rem",
    fontSize: "0.75rem",
    lineHeight: "1",
    backgroundColor: "var(--color-danger)",
    color: "var(--color-solid-fill-foreground, #fff)",
    border: "2px solid var(--bg-app, var(--bg-card))"
  });
  button.append(icon, badge);
  container.append(button);

  let eligible = false;
  let unreadCount = 0;
  let unreadRequest = 0;
  let accountId = window.state?.currentUser?.id;
  let lastScrollY = window.scrollY;
  let scrolledDown = false;
  let scrollThrottle;
  let scrollStop;

  function renderIcon(busy) {
    icon.innerHTML = window.renderIcon?.(busy ? "loader" : "messageSquare", {
      className: busy ? "block animate-spin" : "block",
      size: "lg"
    }) || "";
  }

  function renderUnread() {
    badge.classList.toggle("hidden", unreadCount === 0);
    badge.textContent = unreadCount > 9 ? "9+" : String(unreadCount);
    button.setAttribute("aria-label", unreadCount > 0
      ? `打開問題回報與對話，有 ${unreadCount} 則未讀回覆`
      : "打開問題回報與對話");
  }

  async function refreshUnread() {
    if (!eligible) return;
    const userId = window.state?.currentUser?.id;
    if (userId !== accountId) {
      accountId = userId;
      unreadCount = 0;
      renderUnread();
    }
    const request = ++unreadRequest;
    try {
      const summary = await window.db?.fetchIssueThreadUnread();
      if (!summary || summary.error || request !== unreadRequest || userId !== window.state?.currentUser?.id) return;
      if (summary.total > unreadCount && !button.disabled) {
        const role = window.getUserRoleCode?.(window.state?.currentUser) || summary.role;
        window.showToast?.(role === "admin"
          ? "有回報等你回覆，點右下角泡泡查看"
          : "你的回報有新回覆，點右下角泡泡查看");
      }
      unreadCount = summary.total;
      renderUnread();
    } catch (_) { /* keep the last successful count */ }
  }

  function syncVisibility() {
    const path = window.location.pathname;
    const wasEligible = eligible;
    eligible = (!gate || gate.classList.contains("hidden")) &&
      path !== "/login" && !path.startsWith("/auth") && path !== "/signup";
    container.hidden = !eligible || scrolledDown;
    if (wasEligible === eligible) return false;
    ++unreadRequest;
    if (eligible) void refreshUnread();
    return true;
  }

  function onFocus() {
    if (!syncVisibility()) void refreshUnread();
  }

  function onScroll(event) {
    if (!eligible) return;
    clearTimeout(scrollStop);
    scrollStop = window.setTimeout(() => {
      scrolledDown = false;
      syncVisibility();
    }, 150);
    if (scrollThrottle) return;
    scrollThrottle = window.setTimeout(() => {
      const y = event.target?.scrollTop ?? window.scrollY;
      scrolledDown = y > lastScrollY && y > 50;
      lastScrollY = y;
      scrollThrottle = undefined;
      syncVisibility();
    }, 50);
  }

  async function onClick() {
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    renderIcon(true);
    try {
      await openIssueReport({ tab: "auto" });
    } catch (_) {
      // The shared opener reports the failure for both entry points.
      button.disabled = false;
      button.removeAttribute("aria-busy");
      renderIcon(false);
    }
  }

  renderIcon(false);
  renderUnread();
  syncVisibility();
  document.body.append(container);
  button.addEventListener("click", onClick);
  const observer = gate && new MutationObserver(syncVisibility);
  observer?.observe(gate, { attributes: true, attributeFilter: ["class"] });
  window.addEventListener("popstate", syncVisibility);
  window.addEventListener("focus", onFocus);
  window.addEventListener("scroll", onScroll, { capture: true, passive: true });
  const poll = window.setInterval(() => {
    if (document.visibilityState === "visible" && !syncVisibility()) void refreshUnread();
  }, 60000);
  initOfflineReportSync();

  return {
    getUnreadCount: () => unreadCount,
    dispose() {
      ++unreadRequest;
      observer?.disconnect();
      window.removeEventListener("popstate", syncVisibility);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("scroll", onScroll, true);
      button.removeEventListener("click", onClick);
      clearTimeout(scrollThrottle);
      clearTimeout(scrollStop);
      clearInterval(poll);
      container.remove();
    }
  };
}
