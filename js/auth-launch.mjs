import {
  detectAuthenticationEnvironment,
  shouldGateInteractiveAuth
} from "./auth-environment.js";
import {
  createAuthContinuation,
  parseContinuationFromSearchParams,
  serializeAuthContinuation,
  cleanReturnTo,
  validateContinuation
} from "./auth-continuation.mjs";

const defaultSafeReturnTo = "/";

function normalizeIntent(intent = "login") {
  const safe = String(intent || "");
  const allowed = new Set(["login", "register", "account_center", "step_up", "reconnect_identity", "satellite_sso"]);
  return allowed.has(safe) ? safe : "login";
}

function normalizeStartInput(input = {}) {
  if (input === null || input === undefined) return {};
  if (typeof input === "string") {
    return { intent: "login", returnTo: cleanReturnTo(input) };
  }
  return {
    intent: normalizeIntent(input.intent || "login"),
    returnTo: cleanReturnTo(input.returnTo || defaultSafeReturnTo),
    target: input.target
  };
}

const authLaunch = {
  startInteractiveAuth(input = {}) {
    if (typeof window === "undefined" || !window.auth) {
      return false;
    }

    const normalized = normalizeStartInput(input);
    const continuation = createAuthContinuation(normalized);
    const authEnvironment = detectAuthenticationEnvironment();

    if (shouldGateInteractiveAuth(authEnvironment, { authEnvironmentAcknowledged: false })) {
      this.renderBridge(continuation, authEnvironment);
      return true;
    }

    return window.auth.startInteractiveLogin(continuation, { trigger: input?.trigger });
  },

  renderBridge(continuation, authEnvironment) {
    if (typeof window === "undefined" || !window.auth || typeof window.auth.showEmbeddedBrowserAuthDialog !== "function") {
      return false;
    }

    const validContinuation = validateContinuation(continuation)
      ? continuation
      : parseContinuationFromSearchParams(window.location.search) || null;

    if (!validContinuation) return false;

    window.auth.showEmbeddedBrowserAuthDialog(authEnvironment || detectAuthenticationEnvironment(), serializeAuthContinuation(validContinuation));
    return true;
  },

  parseContinuationFromSearchParams(search = "") {
    return parseContinuationFromSearchParams(search);
  },

  /**
   * 從內建瀏覽器轉過來後接續登入（continuation 由 takeBridgeParams 從網址取出）。
   * 已經登入就不接續（#798）；還在內建瀏覽器裡（轉不出去）也不再自動轉，留在登入卡讓會友自己按。
   * 回傳 true＝已經去登入了。
   */
  resumeFromBridge(continuation, { signedIn = false } = {}) {
    if (!continuation || signedIn) return false;
    if (shouldGateInteractiveAuth(detectAuthenticationEnvironment(), { authEnvironmentAcknowledged: false })) return false;
    if (typeof window === "undefined" || !window.auth) return false;
    window.auth.startInteractiveLogin(continuation, { trigger: "bridge" });
    return true;
  }
};

if (typeof window !== "undefined") {
  window.authLaunch = authLaunch;
}

export { authLaunch };
