// js/app.js

// Import support and core files needed before first paint.
import '../config.js';
import './data/bible_data.js';
import './data/bible_verse_counts.js';
import './copy/zh-Hant.js';
import './data/church_campaign.js';
import './design/design-tokens.js';
import './design/design-system-helpers.js';
import './design/icon-registry.js';
import './design/icons.js';
import './state.js';
import './auth.js';
import './auth-launch.mjs';
import './db.js';
import './utils.js';
import './gamification.js';
import { initModalManager } from './modules/modal-manager.mjs';

import {
  BIBLE_HUB_CONTINUE_RETURN_TO,
  consumeBibleHubResume,
  hubContinueHref,
  launchMemberHubContinue
} from './login-onboarding-gate.mjs';
import { cleanupProductionStorage } from './production-cleanup.mjs';
import { isAppShellVisible, resolvePostLoadTab } from './boot-navigation.mjs';
import { reportBootBeacon } from './performance/boot-beacon.mjs';
import { createAppHashRouting, ROUTE_CHANGED_EVENT } from './app-hash-routing.mjs';
import { commentaryReviewNotificationTarget } from './data/commentary-review.mjs';
import { markAllNotificationsRead } from './modules/notification-read-all.mjs';
import { adminConsoleSectionUrl } from './admin-console-link.mjs';
import { initializePwa } from './pwa/PwaCoordinator.js';
import { VersionWatcher } from './pwa/VersionWatcher.js';
import { createUpdateBanner } from './pwa/UpdateBanner.js';
import { IndexedDbClient } from './pwa/IndexedDbClient.js';
import { OfflineBibleRepository } from './pwa/OfflineBibleRepository.js';
import { initOfflineBibleControls } from './pwa/OfflineBibleControls.js';
import { SupabaseRepository } from './pwa/SupabaseRepository.js';
import { clearBadge, requestNotificationPermission } from '../lib/services/badge-service.ts';
import { installConsoleErrorCapture } from './diagnostics/report-diagnostics.mjs';
import { refreshLoginRetryHint } from './login-retry-hint.mjs';

window.__bootMark?.("core-imports-done");
// 回報時附上最近的 console.error（#548）；window error／unhandledrejection 由 index.html 收
installConsoleErrorCapture();

// 開機除錯表格和 RUM 共用 index.html/app.js/db.js 的 boot:* marks。
function reportBootPerf() {
  try {
    if (window.localStorage.getItem("nlc_debug_boot") !== "1") return;
    const marks = performance.getEntriesByType("mark")
      .filter(m => m.name.startsWith("boot:"))
      .sort((a, b) => a.startTime - b.startTime);
    if (!marks.length) return;
    let prev = 0;
    const rows = marks.map(m => {
      const row = {
        "節點": m.name.replace("boot:", ""),
        "距開頁(ms)": Math.round(m.startTime),
        "距上一步(ms)": Math.round(m.startTime - prev)
      };
      prev = m.startTime;
      return row;
    });
    console.log("%c[BootPerf] 開機各節點耗時", "font-weight:bold;color:#04A9D2;");
    console.table(rows);
  } catch (err) {
    console.warn("[BootPerf] report failed:", err);
  }
}

cleanupProductionStorage(window.localStorage);
initModalManager();

// scripts/bundle.mjs replaces this placeholder with the build timestamp
// (YYYYMMDDHHmmss, same value as /version.json). null in unbundled dev.
const buildVersion = "__BUILD_VERSION__";
const appBuildId = /^\d{14}$/.test(buildVersion) ? buildVersion : null;
window.APP_BUILD_ID = appBuildId;
const moduleCache = {};
// Every lazy view module, as a literal import() so esbuild can code-split each
// into a content-hashed chunk (dist/chunks/<name>.<hash>.js). A tab that stays
// open across a deploy therefore keeps loading ITS OWN build's chunks instead
// of mixing the new server copy of plan.js into old in-memory app/db code.
// No ?v= strings: the hash in the filename is the cache key.
const LAZY_MODULE_LOADERS = {
  home: () => import('./modules/home.js'),
  bible: () => import('./modules/bible.js'),
  plan: () => import('./modules/plan.js'),
  // 計畫分頁的統計、排行、組員狀況（含 Chart.js 載入）；plan.js 第一次要畫這些畫面時才載入（#370）。
  'plan-stats': () => import('./modules/plan-stats.js'),
  // 計畫頁今日小測驗的作答畫面；當天確定有指派給自己的測驗才載入（#370）。
  'plan-quiz': () => import('./modules/plan-quiz.js'),
  profile: () => import('./modules/profile.js'),
  // 管理分頁（#551）：組長看自己範圍的組員。系統管理功能（admin.js、plan-admin.js、
  // campaign-rule-editor.js）在管理後台，會友 App 不載入。
  pastoral: () => import('./modules/pastoral.js'),
  // 管理分頁「測驗」裡的大測驗統計（renderExamStatsPanel）。
  exam: () => import('./modules/exam.js'),
  'team-registration': () => import('./modules/team-registration.js'),
  'onboarding-helper': () => import('./modules/onboarding-helper.js'),
  'issue-report-launcher': () => import('./modules/issue-report-launcher.js'),
  // React + TSX island; its own chunk keeps React out of the initial bundle.
  'issue-report-ui': () => import('./modules/issue-report-ui.js'),
};
const RELEASE_ONBOARDING_STORAGE_KEY = "bible_onboarding_seen_version";
let releaseOnboardingModulePromise = null;
let careReminderBadgeLastRefresh = 0;
// 只讓最後一次送出的查詢更新畫面，較早的結果晚到就丟掉（#768）
let careReminderBadgeTicket = 0;
let notificationsListTicket = 0;

function getReleaseOnboardingVersion(config = window.APP_CONFIG || {}) {
  return String(config.onboardingVersion || config.appVersion || "0.1.1");
}

function isReleaseOnboardingLoginEligible(authClient) {
  if (!authClient) return false;
  if (typeof authClient.isLoggedIn === "function") return authClient.isLoggedIn();
  return Boolean(authClient.loggedIn);
}

function shouldAutoShowReleaseOnboarding({ auth: authClient, syncComplete, storage = window.localStorage, config = window.APP_CONFIG || {} } = {}) {
  if (!isReleaseOnboardingLoginEligible(authClient)) return false;
  if (!syncComplete) return false;
  const version = getReleaseOnboardingVersion(config);
  try {
    return storage?.getItem(RELEASE_ONBOARDING_STORAGE_KEY) !== version;
  } catch {
    return window.__bibleOnboardingSeenInSession !== version;
  }
}

async function loadReleaseOnboardingHelper() {
  if (!releaseOnboardingModulePromise) {
    releaseOnboardingModulePromise = LAZY_MODULE_LOADERS['onboarding-helper']().then((mod) => {
      if (window.__bibleDeferredInstallPrompt && typeof mod.captureInstallPrompt === "function") {
        mod.captureInstallPrompt(window.__bibleDeferredInstallPrompt);
      }
      return mod;
    });
  }
  return releaseOnboardingModulePromise;
}

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  window.__bibleDeferredInstallPrompt = event;
});

window.openOnboardingHelper = async function openLazyOnboardingHelper(options = {}) {
  const mod = await loadReleaseOnboardingHelper();
  return mod.openOnboardingHelper(options);
};

function maybeShowReleaseOnboarding(options = {}) {
  if (!shouldAutoShowReleaseOnboarding(options)) return false;
  window.setTimeout(() => {
    window.openOnboardingHelper?.(options);
  }, 250);
  return true;
}

function updateCareReminderBadge(reminders = []) {
  const unreadReminderKeys = new Set();
  if (Array.isArray(reminders)) {
    reminders.forEach((reminder, index) => {
      if (!reminder || reminder.status === "read") return;
      const reminderId = String(reminder.id || "").trim();
      unreadReminderKeys.add(reminderId ? `id:${reminderId}` : `row:${index}`);
    });
  }
  const count = unreadReminderKeys.size;
  const badgeText = count > 9 ? "9+" : String(count);

  const bellBadge = document.getElementById("notification-bell-badge");
  if (bellBadge) {
    bellBadge.hidden = count === 0;
    bellBadge.textContent = count === 0 ? "" : badgeText;
  }
  const bellButton = document.getElementById("btn-notification-bell");
  if (bellButton) {
    bellButton.setAttribute(
      "aria-label",
      count > 0 ? `通知，${count} 則未讀` : "通知"
    );
  }

}

async function refreshCareReminderBadge(options = {}) {
  if (typeof db === "undefined" || typeof db.fetchCareReminders !== "function") return;
  if (!state.currentUser || !state.currentUser.id) {
    updateCareReminderBadge([]);
    return;
  }

  // 只是鈴鐺數字，不需要太即時。非強制情況（回前景 / 定期）節流 90 秒，
  // 少打三個通知 RPC（care / quiz / exam）。使用者按「已讀」等動作走 force。
  const now = Date.now();
  if (!options.force && now - careReminderBadgeLastRefresh < 90000) return;
  careReminderBadgeLastRefresh = now;
  const ticket = ++careReminderBadgeTicket;

  try {
    const [careResult, quizResult, examResult, issueResult, reviewResult] = await Promise.all([
      db.fetchCareReminders(),
      typeof db.fetchQuizNotifications === "function"
        ? db.fetchQuizNotifications()
        : Promise.resolve({ data: [], error: null }),
      typeof db.fetchExamNotifications === "function"
        ? db.fetchExamNotifications()
        : Promise.resolve({ data: [], error: null }),
      typeof db.fetchIssueThreadUnread === "function"
        ? db.fetchIssueThreadUnread()
        : Promise.resolve({ total: 0, error: null }),
      typeof db.fetchCommentaryReviewNotifications === "function"
        ? db.fetchCommentaryReviewNotifications()
        : Promise.resolve({ data: [], error: null })
    ]);
    if (ticket !== careReminderBadgeTicket) return;
    if (!careResult.error || !quizResult.error || !examResult.error) {
      const issueUnread = Math.max(0, Number(issueResult && issueResult.total) || 0);
      updateCareReminderBadge([
        ...(careResult.data || []),
        ...(quizResult.data || []),
        ...(examResult.data || []),
        // 經文注釋審核（#471）：被指派、待審、通過待發布、退回。
        ...((reviewResult && reviewResult.data) || []),
        // 回報有新回覆：以「未讀」佔位項灌進鈴鐺數字。
        ...Array.from({ length: issueUnread }, (_unused, i) => ({ id: `issue-thread-${i}`, status: "unread" }))
      ]);
    }
  } catch (error) {
    console.warn("Care reminder badge refresh failed:", error);
  }
}

window.updateCareReminderBadge = updateCareReminderBadge;
window.refreshCareReminderBadge = refreshCareReminderBadge;

function safeEscapeHTML(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

async function renderNotificationsList() {
  const container = document.getElementById("notification-list-container");
  if (!container) return;

  container.innerHTML = `<div style="text-align:center; padding:1.5rem; color:var(--text-muted); font-size:0.875rem;"><span class="nlc-icon nlc-icon--sm" data-icon="loading" aria-hidden="true"></span> 載入中...</div>`;
  if (typeof hydrateIcons === "function") hydrateIcons(container);
  const ticket = ++notificationsListTicket;

  const [careResult, quizResult, examResult, issueResult, reviewResult] = await Promise.all([
    db.fetchAllNotifications(),
    typeof db.fetchQuizNotifications === "function"
      ? db.fetchQuizNotifications()
      : Promise.resolve({ data: [], error: null }),
    typeof db.fetchExamNotifications === "function"
      ? db.fetchExamNotifications()
      : Promise.resolve({ data: [], error: null }),
    typeof db.fetchIssueThreadUnread === "function"
      ? db.fetchIssueThreadUnread()
      : Promise.resolve({ total: 0, error: null }),
    typeof db.fetchCommentaryReviewNotifications === "function"
      ? db.fetchCommentaryReviewNotifications()
      : Promise.resolve({ data: [], error: null })
  ]);
  if (ticket !== notificationsListTicket) return;
  const notifications = [
    ...(careResult.data || []),
    ...(quizResult.data || []),
    ...(examResult.data || []),
    ...((reviewResult && reviewResult.data) || [])
  ]
    .sort((left, right) => String(right.createdAt || right.created_at || right.sent_on || "")
      .localeCompare(String(left.createdAt || left.created_at || left.sent_on || "")))
    .slice(0, 20);
  const issueUnread = Math.max(0, Number(issueResult && issueResult.total) || 0);
  if (issueUnread > 0) {
    notifications.unshift({
      type: "issue-thread",
      status: "unread",
      sender: { role: "admin" },
      message: `你的回報有 ${issueUnread} 則新回覆，點此查看。`,
      sent_on: ""
    });
  }
  const error = careResult.error && quizResult.error && examResult.error ? careResult.error : null;

  if (error || !notifications || notifications.length === 0) {
    container.innerHTML = `<div class="notification-popover__empty">目前沒有通知</div>`;
    return;
  }

  container.innerHTML = "";

  const roleNames = {
    member: "組員",
    group_leader: "小組長",
    zone_leader: "區長",
    great_zone_leader: "大區長",
    pastor: "牧者",
    admin: "系統管理員"
  };

  notifications.forEach(item => {
    const div = document.createElement("div");
    div.className = `notification-item ${item.status === 'unread' ? 'notification-item--unread' : ''}`;

    const sender = item.sender || {};
    const senderName = String(sender.name || "").trim() || "—";
    const senderRoleRaw = getUserRoleCode(sender);
    const isQuizNotification = item.type === "quiz";
    const isExamNotification = item.type === "exam";
    const isCommentaryReviewNotification = item.type === "commentary-review";
    const isTeamReminder = String(item.plan_key || "").startsWith("reading-team:");
    const senderRole = isTeamReminder
      ? "隊友"
      : (getRoleDefinition(senderRoleRaw)?.label || roleNames[senderRoleRaw] || "領袖");

    const displaySenderRole = isExamNotification ? "大測驗" : (isQuizNotification ? "小測驗發佈者" : senderRole);
    // 系統管理員發出的通知：只顯示「系統管理員」，不打出本名
    const isAdminSender = senderRoleRaw === "admin";
    const senderLabel = isCommentaryReviewNotification
      ? "經文注釋審核"
      : (isAdminSender ? "來自系統管理員" : `來自${displaySenderRole} ${safeEscapeHTML(senderName)}`);
    const dateStr = item.sent_on || "";

    div.innerHTML = `
      <div class="notification-item__header">
        <span class="notification-item__sender">${senderLabel}</span>
        <span class="notification-item__time">${safeEscapeHTML(dateStr)}</span>
      </div>
      <p class="notification-item__body">${safeEscapeHTML(item.message || "加油！一起穩定讀經。")}</p>
    `;

    div.onclick = async (e) => {
      e.stopPropagation();
      if (item.type === "issue-thread") {
        document.getElementById("notification-popover")?.classList.add("hidden");
        void openIssueReport({ tab: "my-reports" }).catch(() => {});
        return;
      }
      if (item.status === 'unread') {
        div.classList.remove("notification-item--unread");
        if (isCommentaryReviewNotification && typeof db.acknowledgeCommentaryReviewNotification === "function") {
          await db.acknowledgeCommentaryReviewNotification(item.id);
        } else if (isExamNotification && typeof db.acknowledgeExamNotification === "function") {
          await db.acknowledgeExamNotification(item.id);
        } else if (isQuizNotification && typeof db.acknowledgeQuizNotification === "function") {
          await db.acknowledgeQuizNotification(item.id);
        } else {
          await db.acknowledgeCareReminder(item.id);
        }
        await refreshCareReminderBadge({ force: true });
      }
      if (isCommentaryReviewNotification) {
        document.getElementById("notification-popover")?.classList.add("hidden");
        // 被指派／待審 → 個人頁「我的審核」；通過待發布／退回 → 後台「經文注釋」。
        if (commentaryReviewNotificationTarget(item.kind) === "admin") {
          // 經文注釋管理在管理後台（#551：App 不再有系統管理功能）
          const consoleUrl = adminConsoleSectionUrl("commentary");
          if (consoleUrl) window.location.assign(consoleUrl);
        } else {
          window.location.hash = "#/profile/commentary-review";
        }
        return;
      }
      if (isExamNotification && item.paperId) {
        document.getElementById("notification-popover")?.classList.add("hidden");
        // 同分頁導向，不開新視窗：安裝版 PWA / 手機 / 桌機行為一致，也不會被彈窗攔截。
        // 帶上 return，測驗頁關閉時用「上一頁」回到這裡（原分頁狀態由 bfcache 還原）。
        const back = location.pathname + location.search + location.hash;
        location.assign(
          "exam.html?paper=" + encodeURIComponent(item.paperId) +
          "&return=" + encodeURIComponent(back)
        );
        return;
      }
      if (isQuizNotification) {
        const planKey = String(item.globalPlanId || "");
        const quizPlan = [...(state.activePlans || []), ...(state.globalPlans || [])]
          .find(plan => [plan.globalPlanId, plan.id].filter(Boolean).map(String).includes(planKey));
        if (quizPlan) {
          state.activePlan = quizPlan;
          state.planDetailOpen = true;
          state.planActiveSubTab = "today";
          window.currentPlanViewState = "DETAIL";
          const day = Array.isArray(quizPlan.days)
            ? quizPlan.days.find(entry => String(entry.isoDate || "") === String(item.quizDate || ""))
            : null;
          if (day) state.selectedPlanDay = day.dayNum;
          document.getElementById("notification-popover")?.classList.add("hidden");
          await appRouter.switchTab("plan-view", { keepPlanDetail: true });
        }
      }
    };

    container.appendChild(div);
  });

  if (typeof hydrateIcons === "function") {
    hydrateIcons(container);
  }
}

function initNotificationSystem() {
  const bellBtn = document.getElementById("btn-notification-bell");
  const popover = document.getElementById("notification-popover");
  const readAllBtn = document.getElementById("btn-notification-read-all");

  if (!bellBtn || !popover) return;

  function openPopover() {
    popover.classList.remove("hidden");
    bellBtn.setAttribute("aria-expanded", "true");
    const firstFocusable = popover.querySelector("button, [tabindex]");
    if (firstFocusable) firstFocusable.focus();
  }

  function closePopover() {
    popover.classList.add("hidden");
    bellBtn.setAttribute("aria-expanded", "false");
    bellBtn.focus();
  }

  bellBtn.onclick = async (e) => {
    e.stopPropagation();
    const isHidden = popover.classList.contains("hidden");

    document.querySelectorAll(".options-dropdown").forEach(el => el.classList.add("hidden"));

    if (isHidden) {
      openPopover();
      await renderNotificationsList();
    } else {
      closePopover();
    }
  };

  if (readAllBtn) {
    readAllBtn.onclick = async (e) => {
      e.stopPropagation();
      readAllBtn.disabled = true;
      const failed = await markAllNotificationsRead(db);
      readAllBtn.disabled = false;
      // 不直接歸零：回報新回覆要打開對話才算已讀，標記失敗的也還是未讀（#768）
      await Promise.all([
        refreshCareReminderBadge({ force: true }),
        renderNotificationsList()
      ]);
      if (failed.length) {
        alert(`「${failed.join("、")}」的通知沒有標成已讀，請稍後再試。`);
      }
    };
  }

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !popover.classList.contains("hidden")) {
      closePopover();
    }
  });

  document.addEventListener("click", (e) => {
    if (!popover.classList.contains("hidden") && !popover.contains(e.target) && e.target !== bellBtn) {
      closePopover();
    }
  });
}

// A lazy-loaded view module (bible.js/plan.js/home.js/…) is fetched over the
// network like any other request — a momentary blip, or a brief real offline
// window, fails it exactly like any other fetch. Retry a couple of times
// before giving up, since most real-world failures here are transient rather
// than "this file genuinely doesn't exist".
const MODULE_LOAD_RETRY_DELAYS_MS = [400, 1200];
const moduleLoadPromises = new Map();

async function loadModule(name) {
  if (moduleCache[name]) {
    return moduleCache[name];
  }
  if (moduleLoadPromises.has(name)) return moduleLoadPromises.get(name);

  const loader = LAZY_MODULE_LOADERS[name];
  if (!loader) throw new Error(`Unknown lazy module: ${name}`);

  const loading = (async () => {
    let lastErr = null;
    for (let attempt = 0; attempt <= MODULE_LOAD_RETRY_DELAYS_MS.length; attempt++) {
      try {
        const mod = await loader();
        if (name === 'plan' && typeof mod.registerPlanStatsLoader === 'function') {
          mod.registerPlanStatsLoader(() => loadModule('plan-stats'));
        }
        if (name === 'plan' && typeof mod.registerPlanChunkLoader === 'function') {
          mod.registerPlanChunkLoader(chunk => loadModule(chunk));
        }
        if (typeof mod.init === 'function') {
          await mod.init();
        }
        moduleCache[name] = mod;
        return mod;
      } catch (err) {
        lastErr = err;
        const delayMs = MODULE_LOAD_RETRY_DELAYS_MS[attempt];
        if (delayMs === undefined) break;
        console.warn(`[ESM] Attempt ${attempt + 1} to load module ${name} failed, retrying in ${delayMs}ms`, err);
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
    console.error(`Failed to load module ${name} after ${MODULE_LOAD_RETRY_DELAYS_MS.length + 1} attempts:`, lastErr);
    // Hashed chunks from an older deploy can be gone once a new build ships.
    // Let the version check reload a stale build before showing the error.
    try {
      await appVersionWatcher.check({ force: true });
    } catch (_) { /* fall through to the user-facing error */ }
    const moduleError = new Error(`載入頁面元件失敗，請重新整理頁面再試一次。`);
    moduleError.code = "MODULE_LOAD_FAILED";
    moduleError.cause = lastErr;
    throw moduleError;
  })();
  moduleLoadPromises.set(name, loading);
  try {
    return await loading;
  } finally {
    moduleLoadPromises.delete(name);
  }
}

let issueReportLauncher = null;
let issueReportUiLoading = null;
let pendingIssueReportOpen = null;
let openMountedIssueReport = null;

function openIssueReport(detail) {
  if (openMountedIssueReport) return openMountedIssueReport(detail);

  // 明確指定分頁的請求優先於 FAB 的自動選頁。
  if (!pendingIssueReportOpen || detail.tab !== "auto") pendingIssueReportOpen = detail;
  issueReportUiLoading ??= loadIssueReportUi().catch(error => {
    pendingIssueReportOpen = null;
    window.showToast?.(navigator.onLine === false
      ? "目前離線，連上網路後就能打開回報"
      : "問題回報載入失敗，請再試一次");
    throw error;
  }).finally(() => { issueReportUiLoading = null; });
  return issueReportUiLoading;
}

async function loadIssueReportUi() {
  const mod = await loadModule('issue-report-ui');
  return new Promise(resolve => {
    mod.mountIssueReportUi({
      initialOpen: pendingIssueReportOpen,
      initialUnreadCount: issueReportLauncher?.getUnreadCount() ?? 0,
      onReady(open) {
        openMountedIssueReport = open;
        const detail = pendingIssueReportOpen;
        pendingIssueReportOpen = null;
        issueReportLauncher?.dispose();
        issueReportLauncher = null;
        void open(detail);
        resolve();
      }
    });
  });
}

function scheduleIssueReportUiLoad() {
  let loadStarted = false;
  const load = () => {
    if (loadStarted) return;
    loadStarted = true;
    loadModule('issue-report-launcher').then(mod => {
      if (!openMountedIssueReport) issueReportLauncher = mod.mountIssueReportLauncher(openIssueReport);
    }).catch(err => {
      console.warn("[IssueReport] Launcher load failed; continuing without report button.", err);
    });
  };

  window.setTimeout(() => {
    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(load, { timeout: 5000 });
    } else {
      window.setTimeout(load, 2000);
    }
  }, 3000);
}

async function ensurePlanFeatureModulesLoaded() {
  await loadModule('team-registration');
}

// #778：開機時登入卡還開著，就不在背後畫首頁（省下首頁模組與渲染）。之後同一頁收起
// 登入卡（例如從會員中心回來重同步成功）時，開機載的是未登入狀態的資料，這時重新載入
// 使用者資料再畫。延後期間已經切過分頁（深連結等）就不動——導覽號碼前進過就代表畫過；
// appRouter.currentTab 一開始就是 "dashboard-view"，不能拿來判斷。
let bootTabDeferred = false;
function renderTabWhenShellShown(tabId) {
  bootTabDeferred = true;
  const navGen = navRenderGuard.current;
  window.addEventListener("app:shell-shown", async () => {
    if (navRenderGuard.current !== navGen) return;
    try {
      await db.loadUserData(true);
    } catch (err) {
      console.warn("[Boot] user data reload after sign-in failed; rendering with cached state", err);
    }
    if (typeof window.syncActivePlanContext === "function") window.syncActivePlanContext();
    if (typeof updateAdminNavVisibility === "function") updateAdminNavVisibility();
    if (navRenderGuard.current === navGen) await appRouter.switchTab(tabId);
  }, { once: true });
}

function schedulePlanPrewarm() {
  const prewarm = () => {
    if (!isAppShellVisible(document)) return;
    Promise.all([
      loadModule('plan'),
      ensurePlanFeatureModulesLoaded()
    ]).catch(() => {});
  };
  if (isAppShellVisible(document)) prewarm();
  else window.addEventListener("app:shell-shown", prewarm, { once: true });
}

// ─── 計畫資格：只在登入時判斷 ───
// 登入流程（db.init → getUserOnboardingBlock → getLoginGateCopy）只看「已註冊、
// 未停用」（#650），通過了就進 App；計畫的區域、梯次限制由後端加入計畫時擋。計畫分頁 / 首頁的讀經
// 捷徑不再自己重新判斷——這樣冷啟動時 member_context_synced_at 看起來過期，也
// 不會把整個計畫分頁擋掉閃一下。會員資料若之後真的變動（例如會籍被停用），
// 下次登入時會重新判斷。

function hidePlanEligibilityGate() {
  const planView = document.getElementById("plan-view");
  const gate = document.getElementById("plan-eligibility-gate");
  if (planView) planView.classList.remove("plan-view--gated");
  if (gate) gate.classList.add("hidden");
}

// 保留成 no-op：既有呼叫端（home.js 的 openActivePlanFromDashboard /
// startReadingCurrentChapter、plan.js 的 openPlanChapterInReader /
// openPlanInlineReader）不用改，行為就是「不再攔」。
function guardPlanEligibility() { return false; }

window.hidePlanEligibilityGate = hidePlanEligibilityGate;
window.guardPlanEligibility = guardPlanEligibility;

// Paints the visible reader chrome straight from already-loaded global state, so the
// reference is correct the instant #reader-view fades in. It must not wait on the
// lazy-loaded bible.js module, or a stale placeholder flashes before the real chapter.
function paintReaderChromeFromState() {
  const books = window.BIBLE_BOOKS;
  if (!Array.isArray(books) || !state.readerState) return;
  const book = books.find(b => Number(b.id) === Number(state.readerState.bookId));
  if (!book) return;

  const refLabel = document.getElementById("reader-nav-ref-label");
  const isEnglishVersion = ["ESV", "NIV", "NLT", "WEB"].includes(String(state.readerState.version || "").toUpperCase());
  if (refLabel) refLabel.textContent = `${isEnglishVersion ? book.eng : book.name} ${state.readerState.chapter}`;
  const heading = document.getElementById("bible-title");
  if (heading) {
    heading.textContent = isEnglishVersion
      ? `${book.eng} Chapter ${state.readerState.chapter}`
      : `${book.name} ${state.readerState.chapter}章`;
  }

  const version = state.readerState.version || "CUNP";
  const versionLabel = version === "RCUVTS" ? "RCUV" : version;
  const versionBtn = document.getElementById("reader-nav-version-btn");
  const versionSpan = versionBtn ? versionBtn.querySelector("span") : null;
  if (versionSpan) versionSpan.textContent = versionLabel;
  const inlineVersion = document.getElementById("reader-version-inline");
  if (inlineVersion) inlineVersion.textContent = versionLabel;
  const navBadge = document.getElementById("bible-nav-version-badge");
  if (navBadge) navBadge.textContent = versionLabel;
}

// ─── Tab Switching: navRenderGuard lets the newest switchTab call always win.
// A superseded call's own chrome/history side effects are skipped instead of
// blocking the newer navigation from starting — see handleTabClick in
// state.js for the matching guard on the tab-bar click itself. ───
const navRenderGuard = createRenderGuard();

appRouter.switchTab = async function (tabId, options = {}) {
  // ── Offline reading mode: only the Bible reader tab is reachable. Other
  // tabs would just show empty/stale data since offline mode only ever has
  // the small cached snapshot, not a live connection. Redirect (rather than
  // just refusing) so the initial boot navigation still lands somewhere. ──
  if (state.offlineMode && tabId !== "reader-view") {
    if (typeof showToast === "function") {
      showToast("離線閱讀模式僅能使用「讀經」，其他功能請連線後再試");
    }
    if (this.currentTab !== "reader-view") {
      return this.switchTab("reader-view", options);
    }
    return;
  }

  // ── Take a ticket: this call proceeds immediately. If a newer switchTab
  // call starts before this one's async work finishes, this one's tail
  // effects (step 6 below) quietly no-op instead of clobbering the newer
  // navigation's chrome/history state. ──
  const myGen = navRenderGuard.start();
  this.isTabTransitioning = true;
  this.transitioningToTab = tabId;

  const previousTab = this.currentTab;
  if (previousTab && previousTab !== tabId && typeof this.captureTabScroll === "function") {
    this.captureTabScroll(previousTab);
  }

  try {
    // ── Pre-flight: leaving Plan tab — resync the shared state.activePlan
    // pointer. Opening an ended plan's detail view overwrites this single
    // pointer, and nothing else resets it; without this, Home keeps rendering whatever
    // plan was last viewed instead of the user's actual current plan.
    if (previousTab === "plan-view" && tabId !== "plan-view" && typeof window.selectMostRecentActivePlan === "function") {
      state.activePlan = window.selectMostRecentActivePlan(state.activePlans);
    }

    // ── Pre-flight: reader-state cleanup ──
    if (tabId !== "reader-view" || !options.fromPlan) {
      if (state.readerState) state.readerState.fromPlan = false;
    }

    // ── Pre-flight: stop TTS audio ──
    if (tabId !== "reader-view" && typeof window.speechSynthesis !== "undefined") {
      if (previousTab === "reader-view" && typeof window.clearReaderAudioOnPageExit === "function") {
        window.clearReaderAudioOnPageExit();
      } else {
        window.speechSynthesis.cancel();
      }
      const audioBtn = document.getElementById("reader-audio-btn");
      if (audioBtn) audioBtn.classList.remove("active");
    }

    // ── 1. Update currentTab immediately (sync) ──
    this.currentTab = tabId;

    // ── 2. Update nav button states (sync) ──
    document.querySelectorAll(".tab-btn, .mobile-nav-btn").forEach(btn => {
      const target = btn.getAttribute("data-target");
      if (!target) return;
      const isActive = target === tabId;
      btn.classList.toggle("active", isActive);
      if (btn.classList.contains("mobile-nav-btn") || btn.closest(".nav-tabs")) {
        btn.setAttribute("aria-selected", isActive ? "true" : "false");
        if (isActive) btn.setAttribute("aria-current", "page");
        else btn.removeAttribute("aria-current");
      }
    });

    // ── 3. Show/hide view panes (sync) ──
    document.querySelectorAll(".view-pane").forEach(pane => {
      if (pane.id === tabId) {
        pane.classList.remove("hidden");
        pane.classList.add("active");
      } else {
        pane.classList.add("hidden");
        pane.classList.remove("active");
      }
    });

    // Profile subpages are top-level fixed overlays (not nested in #profile-view),
    // so hiding the pane no longer hides them via an ancestor — close explicitly.
    if (state.profileDetailOpen && typeof window.closeProfileDetail === "function") {
      window.closeProfileDetail();
    }

    // Admin section drill-in overlay (mobile) — drop the body state on any tab change.
    if (typeof window.closeAdminSection === "function") {
      window.closeAdminSection();
    }
    // 管理分頁的全頁畫面（範圍選擇、篩選、個人頁，#584）放在 body 底下，換分頁要明確收起；
    // 往下鑽的紀錄（#699）也一起清掉，回來時返回鍵不會退到舊的範圍。
    if (document.body.classList.contains("pastoral-layer-open")
      || document.body.classList.contains("pastoral-scope-drilled")) {
      loadModule('pastoral').then((pastoral) => pastoral.closePastoralLayers()).catch(() => {});
    }

    // ── 3b. Paint reader top bar immediately so it's never stale while the
    // lazy bible.js module loads (avoids the fadeIn-then-label-swap flash) ──
    if (tabId === "reader-view") {
      paintReaderChromeFromState();
    }

    // ── 4. Pre-render state mutations (sync, before any await) ──
    if (tabId === "plan-view" && !options.keepPlanDetail) {
      // Only reset if no active plan: preserve plan detail when re-tapping the plan nav tab
      if (!state.activePlan) {
        state.planDetailOpen = false;
      }
    }
    if (tabId === "plan-view" && options.onboardingPlanDestination === "active-progress" && state.activePlan) {
      state.planDetailOpen = true;
      state.planActiveSubTab = "today";
      window.currentPlanViewState = "DETAIL";
    }

    // ── 5. Load module + render (fully awaited) ──
    if (typeof window.syncActivePlanContext === 'function') {
      window.syncActivePlanContext();
    }

    if (tabId === "dashboard-view") {
      const mod = await loadModule('home');
      if (mod && typeof mod.updateDashboardView === 'function') {
        await mod.updateDashboardView();
      } else if (typeof window.updateDashboardView === 'function') {
        await window.updateDashboardView();
      }

    } else if (tabId === "reader-view") {
      const mod = await loadModule('bible');
      if (mod && typeof mod.renderReaderText === 'function') {
        await mod.renderReaderText();
      } else if (typeof window.renderReaderText === 'function') {
        await window.renderReaderText();
      }

    } else if (tabId === "plan-view") {
      // 計畫資格只在登入時判斷（db.init）。這裡不再重新判斷、不再擋整頁，
      // 直接把計畫分頁渲染出來。
      hidePlanEligibilityGate();
      const [mod] = await Promise.all([
        loadModule('plan'),
        ensurePlanFeatureModulesLoaded()
      ]);
      if (mod && typeof mod.renderPlanView === 'function') {
        await mod.renderPlanView();
      } else if (typeof window.renderPlanView === 'function') {
        await window.renderPlanView();
      }
      if (options.onboardingPlanDestination === "discover" || options.onboardingPlanDestination === "create-personal") {
        if (mod && typeof mod.showDiscoverPlans === "function") {
          await mod.showDiscoverPlans();
        } else if (typeof window.showDiscoverPlans === "function") {
          await window.showDiscoverPlans();
        }
      }

    } else if (tabId === "profile-view") {
      const mod = await loadModule('profile');
      if (typeof window.syncActivePlanContext === 'function') {
        window.syncActivePlanContext();
      }
      if (typeof window.renderProfileView === 'function') {
        await window.renderProfileView();
      }

    } else if (tabId === "admin-view") {
      const adminPane = document.getElementById("admin-view");
      if (adminPane) {
        adminPane.classList.remove("hidden");
        adminPane.style.display = "block";
      }
      // 管理分頁（#551）：組長看自己範圍的組員、系統管理員看全教會；沒有管理角色的人
      // pastoral.js 自己顯示「沒有管理權限」。系統管理功能在管理後台。
      const pastoral = await loadModule('pastoral');
      if (pastoral && typeof pastoral.renderPastoralView === 'function') {
        pastoral.registerExamStatsLoader(() => loadModule('exam'));
        await pastoral.renderPastoralView();
      }
    }

    // ── 6. updateNavigationChrome — THE SINGLE, FINAL CALL ──
    // Only the newest switchTab call gets to touch chrome/history/scroll; an
    // older call that's been superseded quietly stops here instead of
    // undoing what the newer navigation already rendered.
    if (navRenderGuard.isStale(myGen)) return;
    this.updateNavigationChrome();
    refreshCareReminderBadge();

    if (options.restoreTabScroll && typeof this.restoreTabScroll === "function") {
      await this.restoreTabScroll(tabId);
    }

    // #801：首頁的「自己安排讀經」。過了上面的過期檢查才開，會友中途切走就不跳出來；
    // 不等對話框關閉，否則整個換頁流程會卡在這裡。
    if (tabId === "plan-view" && options.onboardingPlanDestination === "create-personal") {
      const plan = await loadModule('plan');
      if (!navRenderGuard.isStale(myGen)) void plan.createPersonalPlanFromDialog();
    }

  } catch (error) {
    console.error(`[Router] switchTab('${tabId}') failed:`, error);
    if (navRenderGuard.isStale(myGen)) return;
    // Best-effort recovery: fall back to the previous (working) tab instead
    // of leaving the user stuck staring at a half-rendered pane whose lazy
    // module (home.js/bible.js/plan.js/…) never finished loading — a failed
    // dynamic import here used to be an unhandled rejection with no visible
    // sign anything went wrong.
    if (previousTab && previousTab !== tabId) {
      this.currentTab = previousTab;
      document.querySelectorAll(".tab-btn, .mobile-nav-btn").forEach(btn => {
        const target = btn.getAttribute("data-target");
        if (!target) return;
        const isActive = target === previousTab;
        btn.classList.toggle("active", isActive);
        if (btn.classList.contains("mobile-nav-btn") || btn.closest(".nav-tabs")) {
          btn.setAttribute("aria-selected", isActive ? "true" : "false");
          if (isActive) btn.setAttribute("aria-current", "page");
          else btn.removeAttribute("aria-current");
        }
      });
      document.querySelectorAll(".view-pane").forEach(pane => {
        if (pane.id === previousTab) {
          pane.classList.remove("hidden");
          pane.classList.add("active");
        } else {
          pane.classList.add("hidden");
          pane.classList.remove("active");
        }
      });
      this.updateNavigationChrome();
    }
    if (typeof showToast === "function") {
      showToast(error && error.code === "MODULE_LOAD_FAILED"
        ? "載入頁面元件失敗，請重新整理頁面再試一次。"
        : "頁面切換失敗，請稍後再試。");
    }
  } finally {
    // ── 7. Release the transition flag — but only if we're still the
    // current navigation. A superseded call must not clear the flags a
    // newer, still-in-flight switchTab call owns. ──
    if (!navRenderGuard.isStale(myGen)) {
      this.isTabTransitioning = false;
      this.transitioningToTab = null;
    }
  }
};

// If the reader's current version has no downloaded offline pack, silently
// switch to whichever offline pack IS installed (remembering the original
// choice in state.readerState.onlinePreferredVersion so the "online" handler
// can restore it later) so offline reading shows real, correctly-labeled
// content instead of the tiny hardcoded BIBLE_FALLBACK mislabeled with the
// unavailable version's name. If nothing has been downloaded at all, this
// intentionally leaves state.readerState.version untouched — the caller may
// still want to warn the user via notifyToast in that case.
async function applyOfflineBibleVersionFallback({ notifyToast = false } = {}) {
  if (!window.offlineBibleRepository) return;
  try {
    const installedPacks = await window.offlineBibleRepository.listInstalledPacks();
    const installedVersions = new Set(installedPacks.map(pack => pack.translation));
    const currentVersion = String(state.readerState.version || "CUNP").toUpperCase();
    if (installedVersions.has(currentVersion)) return;

    const offlineVersion = installedVersions.has("OCCB") ? "OCCB" : (installedVersions.has("WEB") ? "WEB" : null);
    if (!offlineVersion) {
      if (notifyToast && typeof window.showToast === "function") {
        window.showToast("目前離線，且尚未下載離線聖經版本，部分經文可能無法顯示。可到讀經設定下載離線版本。");
      }
      return;
    }

    state.readerState.onlinePreferredVersion = currentVersion;
    state.readerState.version = offlineVersion;
    document.documentElement.dataset.offlineBibleFallback = offlineVersion;

    if (typeof window.updatePillLabels === "function") window.updatePillLabels();
    if (typeof window.renderReaderText === "function" && appRouter.currentTab === "reader-view") {
      window.renderReaderText();
    }
    if (notifyToast && typeof window.showToast === "function") {
      window.showToast(`目前離線，已暫時切換為已下載的「${offlineVersion}」版本經文`);
    }
  } catch (error) {
    console.warn("[PWA] Could not select an installed offline Bible.", error);
  }
}

// Bootstrap the application on DomContentLoaded
// Reloading is only safe when nothing in flight would be lost: unsynced offline
// reading logs, text being typed, or TTS mid-chapter. Otherwise the check
// reports "deferred" and simply retries on the next foreground/interval.
function isSafeToReloadForUpdate() {
  if (Number(document.documentElement.dataset.pendingSyncCount || 0) > 0) return false;
  const active = document.activeElement;
  if (active && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName))) return false;
  try {
    if (window.speechSynthesis && window.speechSynthesis.speaking) return false;
  } catch (_) {}
  return true;
}

// Shown only when an update is found but can't apply silently; the user's tap
// bypasses the safety check (their choice), the next safe foreground doesn't
// need it.
const appUpdateBanner = createUpdateBanner({
  onUpdate: () => appVersionWatcher.check({ force: true, ignoreSafety: true })
});
// Event-driven only, no polling: launch, return to foreground (throttled to one
// probe per 5 min for rapid app switching), a new SW taking control, a chunk
// failing to load, and the 檢查更新 button. Nothing runs while the app is
// closed or backgrounded.
const appVersionWatcher = new VersionWatcher({
  currentVersion: appBuildId,
  isSafeToReload: isSafeToReloadForUpdate,
  onUpdateAvailable: version => appUpdateBanner.show(version),
  minIntervalMs: 5 * 60 * 1000
});
// Manual check from 個人設定 → 檢查更新 (profile.js). The user asked, so skip
// the safety check the same way the banner's tap does.
window.checkAppUpdate = () => appVersionWatcher.check({ force: true, ignoreSafety: true });

// 網址 hash 路由（#370）：開機開到網址指定的畫面，之後把目前畫面寫回網址。
const hashRouting = createAppHashRouting({
  win: window,
  doc: document,
  appRouter,
  state,
  loadModule,
  getLoadedModule: name => moduleCache[name] || null,
  getRole: () => getUserRoleCode(state.currentUser),
  toast: message => { if (typeof showToast === "function") showToast(message); }
});
window.addEventListener(ROUTE_CHANGED_EVENT, () => hashRouting.requestSync());
document.addEventListener("click", event => hashRouting.handleLinkClick(event));

document.addEventListener("DOMContentLoaded", async () => {
  window.__bootMark?.("dom-content-loaded");
  // 在任何東西改網址之前讀出深連結（auth 的 callback 清網址會保留 hash，但保險起見先讀）。
  const bootHashRoute = hashRouting.captureBootRoute();
  // Boot-time check: if the HTML we just got was a stale cached copy, fix it
  // now, before the user has done anything worth preserving.
  appVersionWatcher.check({ force: true }).catch(() => {});
  // Clear badge notification count on app startup / load
  clearBadge().catch(err => console.error("Failed to clear badge on startup:", err));

  // Expose iOS 16.4+ notification permission helper for user gesture triggers
  window.requestPwaNotificationPermission = async () => {
    return requestNotificationPermission();
  };

  // ── 單一「App 回前景」協調器（效能重構 A1）────────────────────────────
  // 以前散在 app.js / auth.js / db.js / profile.js 的 6 個 visibilitychange /
  // focus 監聽器，各自 syncNlcSessionWithSupabase(true) + 重繪，手機每次回前景
  // 就一陣網路風暴 + 整頁 innerHTML 重建。改成一個入口、統一節流、預設只做輕事，
  // 只有偵測到 state 真的壞掉才重抓 + 重繪。
  let _lastForegroundRunAt = 0;
  const FOREGROUND_MIN_INTERVAL_MS = 45000;

  // Session died while the app was open — a data call hit auth.js's authRejected
  // path, which cleared the tokens and blanked state.currentUser. Nothing else
  // brings the login card back up mid-session, so if the app shell is still on
  // screen, surface it. Same !isLoggedIn() guard the online-event handler uses:
  // it only goes false after a confirmed rejection, never a transient network
  // failure (those keep the tokens), so this won't fire on a flaky reconnect.
  // Called both from onAppForeground and from the auth:session-expired event.
  function surfaceLoginCardIfSessionLost() {
    if (typeof db === "undefined" || typeof db.showSessionLostGate !== "function") return;
    const loggedIn = typeof auth !== "undefined" && typeof auth.isLoggedIn === "function" && auth.isLoggedIn();
    if (loggedIn) return;
    const appLayout = document.querySelector(".app-layout");
    const gate = document.getElementById("login-gate");
    const showingApp = appLayout && !appLayout.classList.contains("hidden")
      && (!gate || gate.classList.contains("hidden"));
    if (state.isSupabaseMode && showingApp) {
      db.showSessionLostGate();
    }
  }

  function onAppForeground() {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    // Stale-build check has its own throttle; run it before ours so a resumed
    // PWA picks up a new deploy even inside the 45s foreground window.
    appVersionWatcher.check().catch(() => {});
    const now = Date.now();
    if (now - _lastForegroundRunAt < FOREGROUND_MIN_INTERVAL_MS) return;
    _lastForegroundRunAt = now;

    // 1) 一定要做的輕事：主動續期（到期前才會真的換）+ 通知數（自帶 30s 節流）
    // getValidAccessToken() 內部只在接近到期時才真的續，token 還新鮮就只是讀 localStorage；
    // 回前景直接補一次，別等下一個資料請求 401 才反應（背景期間 timer 常被瀏覽器凍結）。
    try {
      if (typeof auth !== "undefined") {
        auth.scheduleProactiveRefresh?.();
        auth.getValidAccessToken?.().catch(() => {});
      }
    } catch (_) {}
    refreshCareReminderBadge();
    clearBadge().catch(() => {});

    const loggedIn = typeof auth !== "undefined" && typeof auth.isLoggedIn === "function" && auth.isLoggedIn();
    if (typeof db === "undefined") return;
    if (!loggedIn) {
      surfaceLoginCardIfSessionLost();
      return;
    }

    // #738：新登入的會員狀態（自帶 1 小時節流；伺服器 24 小時重查會員中心）
    db.refreshAppSessionState?.();

    const currentTab = (window.appRouter && window.appRouter.currentTab) || "dashboard-view";

    // 2) 只有 state 真的壞掉（背景被記憶體回收）才重抓 + 重繪
    const profileLost = !state.currentUser || !state.currentUser.name;
    const planLost = !state.activePlan && Array.isArray(state.activePlans) && state.activePlans.length > 0;
    if (profileLost || planLost) {
      Promise.resolve(db.loadUserData && db.loadUserData(true)).then(() => {
        if (typeof window.syncActivePlanContext === "function") window.syncActivePlanContext();
        // 用載完當下的分頁重畫，不是開始前記下的那頁：載入期間使用者可能已經換頁（#388）。
        const tabAfterLoad = window.appRouter && window.appRouter.currentTab;
        if (tabAfterLoad && tabAfterLoad !== "reader-view") {
          window.appRouter.switchTab(tabAfterLoad, { keepPlanDetail: true, restoreTabScroll: false });
        }
      }).catch(() => {});
    }

    // 3) Member Hub 回來時：只在「登入閘門」還開著的情況下重同步 + 重新套用登入
    //    閘門（計畫資格只在登入時判斷，計畫分頁本身不再有自己的閘門）。
    const loginGate = document.getElementById("login-gate");
    if (loginGate && !loginGate.classList.contains("hidden") && typeof db.syncNlcSessionWithSupabase === "function") {
      db.syncNlcSessionWithSupabase(true).then(() => db.applyLoginOnboardingGate && db.applyLoginOnboardingGate()).catch(() => {});
    }
    // 看著排行回前景（#667）：超過新鮮期就背景重抓，有變才原地重畫
    if (currentTab === "plan-view" && state.planActiveSubTab === "ranking" && state.activePlan) {
      db.revalidateLeaderboards?.(state.activePlan);
    }
    // 管理分頁（#584）：沒有「更新」鈕，回前景時自動更新（超過 5 分鐘的資料才重拿）
    if (currentTab === "admin-view") {
      loadModule('pastoral').then((pastoral) => pastoral.refreshPastoralOnForeground()).catch(() => {});
    }
    if (currentTab === "profile-view" && typeof db.syncNlcSessionWithSupabase === "function") {
      db.syncNlcSessionWithSupabase(true).then(() => {
        if (typeof window.renderProfileView === "function") window.renderProfileView();
        if (typeof window.renderMemberHubProfileLinks === "function") window.renderMemberHubProfileLinks();
      }).catch(() => {});
    }
  }
  document.addEventListener("visibilitychange", () => onAppForeground());
  window.addEventListener("pageshow", (e) => { if (e && e.persisted) onAppForeground(); });
  // #707：從 Logto 登入頁按返回、頁面由 bfcache 還原時不會重跑開機，登入卡要自己重新判斷提示。
  window.addEventListener("pageshow", (e) => {
    if (e && e.persisted) refreshLoginRetryHint(document.getElementById("login-gate"));
  });
  // auth.js fires this the moment getValidAccessToken() gives up (tokens already
  // cleared). Surface the login card immediately, not only on the next foreground.
  window.addEventListener("auth:session-expired", () => surfaceLoginCardIfSessionLost());

  // Initialize Theme
  try {
    initTheme();
  } catch (err) {
    console.error("Failed to initialize theme:", err);
  }

  try {
    initNotificationSystem();
  } catch (err) {
    console.error("Failed to initialize notification system:", err);
  }

  if (typeof ComponentSkeletonLoader !== "undefined") {
    ComponentSkeletonLoader.applyBootSkeletons();
  }

  // Initialize Routing
  try {
    appRouter.init();
    if (typeof hydrateIcons === "function") hydrateIcons();
  } catch (err) {
    console.error("Failed to initialize routing:", err);
  }

  // Initialize Settings & State Loading
  try {
    loadLocalSettings();
  } catch (err) {
    console.error("Failed to load local settings:", err);
  }

  // Initialize Database Connection & Auth
  // db.init() handles: OIDC callback, session sync, and returns early after auth is established.
  // loadUserData() is called exactly once after init() to populate state.
  // 會友可先按登入，舊 session 也可能直接轉 SSO，兩者都可能早於首分頁完成。
  const reportLoginGateBoot = () => {
    if (!isAppShellVisible(document)) reportBootBeacon({ kind: "boot", buildId: appBuildId, loggedIn: false });
  };
  document.getElementById("btn-gate-nlc-login")?.addEventListener("click", reportLoginGateBoot, { capture: true });
  window.addEventListener("pagehide", reportLoginGateBoot);
  let initialSessionSyncSucceeded = false;
  window.__bootMark?.("db-init-start");
  try {
    initialSessionSyncSucceeded = await db.init() === true;
  } catch (err) {
    console.error('Failed to initialize database connection & auth:', err);
    window.__bootReportError?.(err);
    // 出錯時主畫面和登入卡都還沒打開＝白屏；至少顯示一張能操作的登入卡（#415）。
    try {
      db.showBootFailureGate();
    } catch (gateErr) {
      console.error('Failed to show the login gate after a boot failure:', gateErr);
    }
  }
  window.__bootMark?.("db-init-done");

  // Arm the proactive refresh timer even when db.init() reused an
  // already-valid cached session and never touched the tokens itself — that
  // fast path (see syncNlcSessionWithSupabase) never calls _saveTokens.
  if (typeof auth !== "undefined" && typeof auth.scheduleProactiveRefresh === "function") {
    auth.scheduleProactiveRefresh();
  }

  // One authoritative path for reading-log snapshots and mutations.
  const repositoryCache = "indexedDB" in window ? new IndexedDbClient() : null;
  window.pwaDataStore = repositoryCache;
  window.offlineBibleRepository = new OfflineBibleRepository({ dbClient: repositoryCache });
  initOfflineBibleControls(window.offlineBibleRepository).catch(error => {
    console.warn("[PWA] Offline Bible controls failed to initialize.", error);
  });
  if (state.offlineMode) {
    await applyOfflineBibleVersionFallback();
  }
  window.readingLogRepository = new SupabaseRepository({
    table: "reading_logs",
    clientProvider: () => window.state?.supabase,
    cacheClient: repositoryCache
  });
  window.readingLogRepository.addEventListener("data", event => {
    document.documentElement.dataset.readingDataSource = event.detail.source;
    document.documentElement.dataset.readingDataStale = String(Boolean(event.detail.stale));
  });
  window.readingLogRepository.addEventListener("error", event => {
    const error = event.detail;
    document.documentElement.dataset.repositoryError = error.category || "unknown";
    console.error(`[Repository:reading_logs] ${error.operation} failed (${error.category})`, error);
  });
  // Load all user data in one shot. db.init() guarantees auth is resolved before we reach here.
  try {
    // Render the initial view only after ALL data is ready. (Quick-launch Bible
    // no longer boots this app at all: index.html redirects a bare "/" to the
    // standalone /read page before anything loads — #416.)
    const resumePlan = consumeBibleHubResume(window.location.search);
    if (resumePlan) {
      const cleaned = new URL(window.location.href);
      cleaned.searchParams.delete("resume");
      const nextSearch = cleaned.searchParams.toString();
      window.history.replaceState(
        {},
        document.title,
        cleaned.pathname + (nextSearch ? `?${nextSearch}` : "") + cleaned.hash
      );
    }
    // allSettled, not all: a stale/expired NLC session makes the data-layer shim
    // reject (getValidAccessToken throws). That must NOT abort the first render —
    // db.init() has already shown the login gate for a bad session, and for a
    // session that only degraded mid-boot an empty dashboard the user can refresh
    // is still far better than a black screen.
    window.__bootMark?.("initial-data-load-start");
    const dataLoadPromise = Promise.allSettled([
      db.fetchRoleDefinitions(),
      db.loadUserData(true)
    ]);

    // 分頁列在資料載入期間已經可以點。記下現在的導覽號碼，載完再比對，
    // 使用者中途切過分頁就不要把他拉走（#388）。
    const navGenBeforeDataLoad = navRenderGuard.current;

    // 快取先畫（#630）：有上次的開機快照就先用它畫首頁，不等上面的網路資料。
    // 這次 switchTab 會讓導覽號碼前進，資料回來時就走下面「原地重畫目前分頁」那條路，
    // 不重設捲動位置。快照不能用（第一次開、換人、太舊、深連結）就照舊等網路。
    if (initialSessionSyncSucceeded && !resumePlan && !bootHashRoute && isAppShellVisible(document)) {
      try {
        if (await db.applyBootSnapshot()) {
          if (typeof updateAdminNavVisibility === 'function') updateAdminNavVisibility();
          await appRouter.switchTab("dashboard-view");
          window.__bootMark?.("snapshot-tab-rendered");
        }
      } catch (err) {
        console.warn("[BootSnapshot] render from snapshot failed, waiting for live data:", err);
      }
    }

    const [roleResult, userDataResult] = await dataLoadPromise;
    window.__bootMark?.("initial-data-load-done");
    if (roleResult.status === "rejected") {
      console.error("Role definitions load failed during boot:", roleResult.reason);
    }
    if (userDataResult.status === "rejected") {
      console.error("Initial user-data load failed during boot:", userDataResult.reason);
    }
    const initialDataLoadSucceeded = userDataResult.status === "fulfilled" && userDataResult.value === true;

    if (typeof window.syncActivePlanContext === 'function') {
      window.syncActivePlanContext();
    }

    // Update role-dependent UI now that profile data is loaded
    if (typeof updateAdminNavVisibility === 'function') updateAdminNavVisibility();

    const userNavigatedDuringLoad = navRenderGuard.current !== navGenBeforeDataLoad;
    const postLoadTab = resolvePostLoadTab({
      landingTab: resumePlan ? "plan-view" : "dashboard-view",
      navGenAtStart: navGenBeforeDataLoad,
      navGenNow: navRenderGuard.current,
      currentTab: appRouter.currentTab
    });
    const deferToBootRoute = !!bootHashRoute && !resumePlan && isAppShellVisible(document);
    if (postLoadTab === "reader-view" && appRouter.currentTab === "reader-view") {
      // Reader was already rendered without plan data (e.g. read-status
      // checkboxes); refresh just the text now that plans/reading logs are in
      // — switchTab would reset the reader's scroll position.
      if (typeof window.renderReaderText === 'function') {
        window.renderReaderText();
      }
    } else if (userNavigatedDuringLoad) {
      // The user's tab (or the boot-snapshot dashboard, #630) rendered before the
      // live plans/profile arrived — redraw it in place.
      await appRouter.switchTab(postLoadTab, { keepPlanDetail: true, restoreTabScroll: false });
    } else if (!deferToBootRoute) {
      if (isAppShellVisible(document)) await appRouter.switchTab(postLoadTab);
      else renderTabWhenShellShown(postLoadTab);
    }
    // 有深連結就在這裡開（不先畫一次首頁）；開不了（離線模式、出錯）就退回預設分頁。
    const openedBootRoute = await hashRouting.finishBoot({
      userNavigated: userNavigatedDuringLoad,
      skipRoute: !!resumePlan
    });
    if (deferToBootRoute && !userNavigatedDuringLoad && !openedBootRoute) {
      await appRouter.switchTab(postLoadTab);
    }
    // 登入卡開著時首頁延後到收起登入卡才畫（renderTabWhenShellShown），這裡沒有分頁畫完。
    if (!bootTabDeferred) window.__bootMark?.("first-tab-rendered");
    reportBootBeacon({ kind: "boot", buildId: appBuildId, loggedIn: isAppShellVisible(document) });
    reportBootPerf();
    // #738：新登入的裝置開機只看標記就進來，會員狀態（停用、還沒註冊、session 被撤銷）背景跟伺服器確認
    db.refreshAppSessionState?.();
    refreshCareReminderBadge({ force: true });
    if (state.optimisticBootPending) {
      // Optimistic boot (see db.js init()): db.init() already returned true
      // from a cached identity, not a confirmed live sync, so
      // initialSessionSyncSucceeded isn't trustworthy yet for gating the
      // onboarding modal. Defer the check to whenever the background
      // reconciliation actually settles, without blocking anything above
      // this line on it.
      window.addEventListener("auth:background-sync-settled", (event) => {
        maybeShowReleaseOnboarding({
          auth,
          syncComplete: Boolean(event.detail?.success) && initialDataLoadSucceeded === true,
          storage: window.localStorage,
          config: window.APP_CONFIG
        });
      }, { once: true });
    } else {
      maybeShowReleaseOnboarding({
        auth,
        syncComplete: initialSessionSyncSucceeded && initialDataLoadSucceeded === true,
        storage: window.localStorage,
        config: window.APP_CONFIG
      });
    }

    // Organization-directory data is not required for the first dashboard paint.
    // Load it in the background so larger churches do not block app startup.
    db.loadOrgStructure().catch(error => {
      console.warn("Organization directory load failed after startup", error);
    });
  } catch (err) {
    console.error('Failed to load initial data & render dashboard:', err);
    reportLoginGateBoot();
  } finally {
    if (typeof ComponentSkeletonLoader !== 'undefined') {
      ComponentSkeletonLoader.clearBootInlineSkeletons();
    }
  }

  // Mount the report action independently of PWA initialization so a slow service worker cannot hide it.
  scheduleIssueReportUiLoad();

  // PWA registration and authenticated offline reading queue.
  try {
    await initializePwa();
  } catch (error) {
    console.warn("[PWA] Initialization failed; continuing in online-only mode.", error);
  }

  window.addEventListener("pwa:sync-status", event => {
    const detail = event.detail || {};
    document.documentElement.dataset.syncState = detail.status || "idle";
    document.documentElement.dataset.pendingSyncCount = String(detail.pending || 0);
    if (detail.status === "queued" && typeof showToast === "function") {
      showToast("已離線儲存，恢復網路後會自動同步");
    } else if (detail.status === "complete" && detail.pending === 0 && typeof showToast === "function") {
      showToast("離線讀經進度已同步");
    }
  });

  // The only place a genuine app-shell update is reported: fires once the new
  // service worker has actually taken control (see ServiceWorkerRegistrar.js).
  // Routine focus-triggered data refreshes must never claim "已更新" themselves.
  window.addEventListener("pwa:update-ready", () => {
    // A new SW taking control does not swap the code already running in this
    // tab, so don't claim "已更新" here — let the version check decide whether
    // this tab is actually stale and reload it if so.
    appVersionWatcher.check({ force: true }).catch(() => {});
  });

  window.addEventListener("offline", () => {
    if (window.db?.tryRestoreOfflineSession?.()) {
      window.showToast?.("已切換為離線閱讀模式");
      if (appRouter.currentTab !== "reader-view") {
        appRouter.switchTab("reader-view");
      }
    }
    applyOfflineBibleVersionFallback({ notifyToast: true });
  });

  window.addEventListener("online", async () => {
    // Restore the reader's actual preferred version whenever offline
    // substituted it — independent of state.offlineMode, since a normal
    // online session that simply loses connectivity mid-use never sets that
    // flag (it only marks the cached-trusted-identity offline login path).
    const preferredVersion = state.readerState.onlinePreferredVersion;
    if (preferredVersion) {
      state.readerState.version = preferredVersion;
      delete state.readerState.onlinePreferredVersion;
      delete document.documentElement.dataset.offlineBibleFallback;
      if (typeof window.updatePillLabels === "function") window.updatePillLabels();
      if (typeof window.renderReaderText === "function" && appRouter.currentTab === "reader-view") {
        window.renderReaderText();
      }
      window.showToast?.(`已恢復連線，切回「${preferredVersion}」版本經文`);
    }

    if (!state.offlineMode || typeof auth === "undefined" || !auth.isLoggedIn()) return;
    try {
      await window.db.syncNlcSessionWithSupabase(true);
      void moduleCache['issue-report-launcher']?.flushOfflineReports({ retryAfterInFlight: true });
      await db.loadUserData(true);
      window.showToast?.("已恢復連線並同步登入狀態");
      if (appRouter.currentTab) await appRouter.switchTab(appRouter.currentTab);
    } catch (error) {
      console.warn("Online session revalidation failed", error);
      // Only send the user back to the login gate once auth itself has
      // actually given up — auth.isLoggedIn() only goes false after a
      // confirmed rejection (refreshTokens' authRejected path clears stored
      // tokens). A transient failure right as connectivity returns (spotty
      // signal, the reconnect event firing before the network is truly
      // usable) leaves tokens intact, so isLoggedIn() stays true and this
      // does nothing — the next natural retry (focus, tab switch) picks it
      // back up instead of yanking the user out of what they were doing.
      if (typeof auth.isLoggedIn === "function" && !auth.isLoggedIn() && typeof window.db.showSessionLostGate === "function") {
        window.db.showSessionLostGate();
      }
    }
  });

  // ── Background pre-warm once the app shell is visible ──
  schedulePlanPrewarm();

  // 回前景的處理已收斂到單一 onAppForeground()（見上方效能重構 A1）。

  // ── Android 返回鍵相容防線：首頁雙擊退出保護與 Tab 返回攔截 ──
  (function() {
    let lastBackPress = 0;
    const doublePressInterval = 2000; // 2 秒

    // 初始化/切換首頁時 push 虛擬 Root 紀錄，用以攔截返回鍵
    function pushRootState() {
      // 登入頁開著時不塞：iOS 會把當下畫面存成「上一頁」的左滑預覽，之後一直看到登入頁（#389）。
      if (!isAppShellVisible(document)) return;
      if (!window.history.state || !window.history.state.isAppRoot) {
        // 底下這一筆標成 base：之後 popstate 回到 state 是 null 的紀錄，就知道是新開的
        // hash（網址列手打、點了 #/ 連結），不是返回鍵（#370）。
        // 網址明確帶 location.href，hash 路由不依賴各瀏覽器對空字串網址的處理。
        window.history.replaceState({ ...(window.history.state || {}), isAppBase: true }, "", window.location.href);
        window.history.pushState({ isAppRoot: true }, "", window.location.href);
      }
    }

    // 監聽 popstate
    window.addEventListener("popstate", (event) => {
      if (event.state === null && hashRouting.handleFreshNavigation()) return;
      // 回到 root 紀錄不用做事，但網址可能是那一筆舊的，改回目前畫面。
      if (event.state && event.state.isAppRoot) hashRouting.requestSync();

      // 1. 檢查當前是否有 Vanilla Modal 開啟
      const versionPicker = document.getElementById("bible-version-picker-modal");
      const isPickerOpen = versionPicker && !versionPicker.classList.contains("hidden");

      const badgeDetail = document.getElementById("badge-detail-page");
      const isBadgeOpen = badgeDetail && !badgeDetail.classList.contains("hidden");

      const profileSub = state.profileDetailOpen
        && document.getElementById(`profile-tab-content-${state.profileDetailOpen}`);
      const isProfileSubOpen = !!(profileSub && !profileSub.classList.contains("hidden"));

      const isAdminSectionOpen = document.body.classList.contains("admin-section-open");

      // 判斷是否退回到了底層 (沒有 root state 了)
      const hasRootState = event.state && event.state.isAppRoot;
      const hasModalState = event.state && event.state.modalId;

      if (!hasRootState && !hasModalState) {
        // 如果有任何原生彈窗開啟，攔截返回鍵並優先關閉它們
        if (isPickerOpen) {
          const closeBtn = document.getElementById("version-picker-close");
          if (closeBtn) closeBtn.click();
          else versionPicker.classList.add("hidden");
          pushRootState();
          return;
        }

        if (isBadgeOpen) {
          const closeBtn = document.getElementById("badge-page-back-btn");
          if (closeBtn) closeBtn.click();
          else if (typeof window.closeBadgeDetailPage === "function") window.closeBadgeDetailPage();
          else badgeDetail.classList.add("hidden");
          pushRootState();
          return;
        }

        // 自己安排讀經／個人計畫表單（#801）：返回鍵先退一步，沒有上一步就取消，不離開計畫分頁。
        const personalPlanBack = document.querySelector(
          "#personal-plan-start-dialog [data-start-back], #personal-plan-start-dialog [data-start-close], #personal-plan-dialog [data-personal-plan-cancel]"
        );
        if (personalPlanBack) {
          personalPlanBack.click();
          pushRootState();
          return;
        }

        // 閱讀器的經文注釋面板（#447）：返回鍵只關面板，留在閱讀器。
        if (typeof window.closeReaderCommentarySheet === "function"
          && window.closeReaderCommentarySheet()) {
          pushRootState();
          return;
        }

        // 雲柱測驗後台（#317）：返回鍵先關它的彈窗、再關完整頁面，都沒有才離開後台區塊。
        if (typeof window.closeAdminLightningQuizLayer === "function"
          && window.closeAdminLightningQuizLayer()) {
          pushRootState();
          return;
        }

        // 管理分頁的全頁畫面（#584）：返回鍵一次關一層（範圍選擇先退回上一步），留在管理分頁。
        if (document.body.classList.contains("pastoral-layer-open")) {
          loadModule('pastoral').then((pastoral) => pastoral.closePastoralLayer()).catch(() => {});
          pushRootState();
          return;
        }

        // 管理分頁從比較卡／麵包屑往下鑽過（#699）：返回鍵一次退一層範圍，退到底才離開分頁。
        if (document.body.classList.contains("pastoral-scope-drilled")
          && window.appRouter && window.appRouter.currentTab === "admin-view") {
          loadModule('pastoral').then((pastoral) => pastoral.stepBackPastoralScope()).catch(() => {});
          pushRootState();
          return;
        }

        // Admin section drill-in (mobile) — back returns to the function list.
        if (isAdminSectionOpen) {
          if (typeof window.closeAdminSection === "function") window.closeAdminSection();
          else document.body.classList.remove("admin-section-open");
          pushRootState();
          return;
        }

        // A profile subpage is a top-level overlay — back should close it in
        // place and leave the user on the profile tab, not jump to dashboard.
        if (isProfileSubOpen) {
          if (typeof window.closeProfileDetail === "function") window.closeProfileDetail();
          else profileSub.classList.add("hidden");
          pushRootState();
          return;
        }

        // 沒有彈窗開啟時，執行首頁或 Tab 導航邏輯
        const currentTab = window.appRouter ? window.appRouter.currentTab : "dashboard-view";

        if (currentTab === "dashboard-view") {
          // 在首頁：實施雙擊退出保護
          const now = Date.now();
          if (now - lastBackPress < doublePressInterval) {
            window.close();
          } else {
            lastBackPress = now;
            if (typeof showToast === "function") {
              showToast("再按一次返回鍵退出應用", doublePressInterval);
            }
            pushRootState();
          }
        } else {
          // 不在首頁：自動導回首頁，提升操作體驗
          if (window.appRouter && typeof window.appRouter.switchTab === "function") {
            window.appRouter.switchTab("dashboard-view").then(() => {
              pushRootState();
            }).catch(() => {
              pushRootState();
            });
          } else {
            pushRootState();
          }
        }
      }
    });

    // 啟動時與路由切換時，確保 Root State 存在
    pushRootState();
    // 啟動時停在登入頁、之後在同一頁完成登入（例如從 Member Hub 回來重同步）：
    // 等 App 畫面真的畫出來（兩個 frame）再塞，預覽才會是 App 而不是登入頁。
    window.addEventListener("app:shell-shown", () => {
      requestAnimationFrame(() => requestAnimationFrame(pushRootState));
    });

    // 攔截 switchTab 以在切換 Tab 時重新確認/鎖定 history 狀態。
    // 只有「還是最新一次」的切換才 push history，過期的切換完成時安靜跳過，
    // 避免快速連續切分頁時 history 被重複/錯序寫入。
    if (window.appRouter) {
      const originalSwitchTab = window.appRouter.switchTab;
      window.appRouter.switchTab = async function(tabId, options) {
        const callPromise = originalSwitchTab.call(this, tabId, options);
        const myGen = navRenderGuard.current;
        const result = await callPromise;
        if (!navRenderGuard.isStale(myGen)) pushRootState();
        return result;
      };
    }
  })();

});
