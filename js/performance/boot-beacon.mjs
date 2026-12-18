const MAX_MS = 120_000;
const EFFECTIVE_TYPES = new Set(["slow-2g", "2g", "3g", "4g"]);

function milliseconds(value) {
  return Number.isFinite(value) && value >= 0 && value <= MAX_MS ? Math.round(value) : null;
}

function deviceType({ userAgent = "", maxTouchPoints = 0 }) {
  if (/iPhone|iPad|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && maxTouchPoints > 1)) return "ios";
  if (/Android/i.test(userAgent)) return "android";
  if (/Windows NT|Macintosh|X11|CrOS|Linux/i.test(userAgent)) return "desktop";
  return "other";
}

function markTime(performance, name) {
  return performance.getEntriesByName(`boot:${name}`, "mark")[0]?.startTime;
}

function loginReadyMs(performance, document) {
  const gate = document?.getElementById("login-gate");
  const button = document?.getElementById("btn-gate-nlc-login");
  if (!gate || gate.classList.contains("hidden") || button?.dataset.loginGateMode !== "sso"
    || button.disabled || button.classList.contains("hidden")) return null;
  return milliseconds(markTime(performance, "login-gate-shown"));
}

function bootMeasurements(performance, document, loggedIn) {
  const sessionStart = markTime(performance, "app-session-check-start");
  const sessionEnd = markTime(performance, "app-session-check-done");
  const firstContentPaint = performance.getEntriesByType("paint").find(entry => entry.name === "first-contentful-paint");
  return {
    first_paint_ms: milliseconds(firstContentPaint?.startTime),
    session_check_ms: milliseconds(sessionEnd - sessionStart),
    login_ready_ms: loggedIn ? null : loginReadyMs(performance, document),
    first_tab_ms: milliseconds(markTime(performance, "first-tab-rendered")),
    data_ready_ms: milliseconds(markTime(performance, "initial-data-load-done")),
    snapshot_tab_ms: milliseconds(markTime(performance, "snapshot-tab-rendered"))
  };
}

export function createBootReporter(browser = globalThis) {
  const attempted = new Set();
  return ({ kind, buildId, loggedIn, rankingStartedAt }) => {
    try {
      const { navigator, performance } = browser;
      if (!/^\d{14}$/.test(buildId) || attempted.has(kind) || typeof navigator?.sendBeacon !== "function") return;

      let measurements;
      if (kind === "boot") {
        measurements = bootMeasurements(performance, browser.document, loggedIn);
        if (measurements.first_tab_ms === null && measurements.login_ready_ms === null) return;
      } else if (kind === "plan-ranking") {
        const duration = milliseconds(performance.now() - rankingStartedAt);
        if (!Number.isFinite(rankingStartedAt) || duration === null) return;
        measurements = { duration_ms: duration };
      } else {
        return;
      }

      const effectiveType = navigator.connection?.effectiveType;
      const payload = {
        kind,
        logged_in: Boolean(loggedIn),
        snapshot_hit: Number.isFinite(markTime(performance, "snapshot-tab-rendered")),
        device: deviceType(navigator),
        standalone: navigator.standalone === true || Boolean(browser.matchMedia?.("(display-mode: standalone)")?.matches),
        build_id: buildId,
        effective_type: EFFECTIVE_TYPES.has(effectiveType) ? effectiveType : null,
        ...measurements
      };

      attempted.add(kind);
      navigator.sendBeacon("/api/perf/boot", JSON.stringify(payload));
    } catch {
      // 量測無法上報時，開機與分頁照常執行。
    }
  };
}

export const reportBootBeacon = createBootReporter();
