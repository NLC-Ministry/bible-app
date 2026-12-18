// ============================================================
// auth.js - Logto OIDC & NLC Member Hub Integration Client
// ============================================================

import {
  AUTH_POLICY_VERSION,
  createAuthContinuation,
  cleanReturnTo,
  parseContinuationFromSearchParams,
  parseAuthContinuation,
  serializeAuthContinuation
} from "./auth-continuation.mjs";
import {
  detectAuthenticationEnvironment,
  shouldGateInteractiveAuth
} from "./auth-environment.js";
import { createSessionExpiredError } from "./copy/auth-messages.mjs";
import {
  BOOT_FETCH_TIMEOUT_MS,
  TOKEN_HARD_TIMEOUT_MS,
  TOKEN_LOCK_WAIT_MS,
  TOKEN_SOFT_TIMEOUT_MS,
  fetchWithTimeout,
  requestLockWithTimeout,
  withSoftTimeout
} from "./net-timeout.mjs";
import {
  APP_SESSION_KEY,
  clearPendingLogout,
  createAppTicketClient,
  postAuthLogout,
  setPendingLogout
} from "./auth/app-ticket.mjs";
import { buildLoginUrl } from "./auth/boot-state.mjs";
import { clearPageLoginError } from "./login-retry-hint.mjs";
import {
  LEGACY_TOKEN_KEYS,
  SILENT_UPGRADE_GUARD_KEY,
  clearSilentUpgradeMarker,
  rememberNewLoginOff
} from "./auth/boot-session.mjs";

// #615：下一次登入要 Logto 顯示登入頁（prompt=login）。登出會整頁重載，所以存 localStorage。
// 這不是登入狀態，刻意不放進 auth.keys（那些會被各種清除流程整批刪掉），用一次就刪。
const SIGN_IN_PROMPT_KEY = "nlc_auth_sign_in_prompt";

// #738：這台裝置用新登入的標記（APP_SESSION_KEY，見 js/auth/app-ticket.mjs）。
// 不放進 auth.keys：舊 token 被 Logto 拒絕時的整批清除不能清到它。

const auth = {
  config: {
    issuer: (typeof NLC_CONFIG !== "undefined" && NLC_CONFIG.issuer) || "https://sso.newlife.org.tw/oidc",
    clientId: (typeof NLC_CONFIG !== "undefined" && NLC_CONFIG.clientId) || "",
    memberHubUrl: (typeof NLC_CONFIG !== "undefined" && NLC_CONFIG.memberHubUrl) || "https://member.newlife.org.tw",
    scopes: (typeof NLC_CONFIG !== "undefined" && NLC_CONFIG.scopes) || "openid profile email phone offline_access member:read.basic",
    platformResource: (typeof NLC_CONFIG !== "undefined" && NLC_CONFIG.platformResource) || "https://platform.newlife.org.tw"
  },

  keys: {
    accessToken: "nlc_access_token",
    idToken: "nlc_id_token",
    refreshToken: "nlc_refresh_token",
    expiresAt: "nlc_token_expires_at",
    state: "nlc_auth_state",
    verifier: "nlc_auth_verifier",
    nonce: "nlc_auth_nonce",
    flowId: "nlc_auth_flow_id",
    continuation: "nlc_auth_continuation",
    continuationVersion: "nlc_auth_continuation_version",
    planRecoveryFlow: "nlc_auth_plan_recovery",
    // #707：登入開始的時間，回到 App 時用來判斷「剛才的登入沒回來」（js/login-retry-hint.mjs）。
    flowStartedAt: "nlc_auth_flow_started_at",
    memberContext: "nlc_member_context",
    supabaseAccessToken: "nlc_supabase_access_token",
    supabaseExpiresAt: "nlc_supabase_expires_at",
    supabaseProfile: "nlc_supabase_profile"
  },

  metadata: null,

  _joinUrl(base, path) {
    return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
  },

  getMemberHubUrl(path = "") {
    const base = (this.config.memberHubUrl || "https://member.newlife.org.tw").replace(/\/+$/, "");
    if (!path) return base;
    return this._joinUrl(base, path);
  },

  openMemberHub(path = "") {
    const url = this.getMemberHubUrl(path);
    window.open(url, "_blank", "noopener,noreferrer");
  },

  isMemberHubSession() {
    return this.isLoggedIn();
  },

  _metadataCacheKey: "nlc_oidc_metadata",
  _metadataFreshMs: 24 * 60 * 60 * 1000,

  _readCachedMetadata() {
    try {
      const raw = localStorage.getItem(this._metadataCacheKey);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (!obj || obj.issuer !== this.config.issuer) return null;
      if (!obj.meta || !obj.meta.authorization_endpoint || !obj.meta.token_endpoint) return null;
      return obj;
    } catch (_) { return null; }
  },

  async _fetchMetadata() {
    if (this.metadata) return this.metadata;

    // 冷啟動先吃 localStorage 快取（24h 內視為新鮮）——行動網路下 .well-known
    // 抓不到就不會卡住續期 / 登入健康檢查。
    const cached = this._readCachedMetadata();
    if (cached && Date.now() - (cached.__fetchedAt || 0) < this._metadataFreshMs) {
      this.metadata = cached.meta;
      return cached.meta;
    }

    const issuer = this.config.issuer.replace(/\/+$/, "");
    const candidates = [this._joinUrl(issuer, ".well-known/openid-configuration")];

    if (issuer.endsWith("/oidc")) {
      candidates.push(this._joinUrl(issuer.slice(0, -5), ".well-known/openid-configuration"));
    } else {
      candidates.push(this._joinUrl(issuer, "oidc/.well-known/openid-configuration"));
    }

    let lastError = null;
    for (const url of candidates) {
      try {
        const response = await fetchWithTimeout(url, { headers: { Accept: "application/json" } }, BOOT_FETCH_TIMEOUT_MS);
        if (!response.ok) {
          lastError = new Error(`OIDC discovery failed: ${response.status} ${url}`);
          continue;
        }

        const metadata = await response.json();
        if (metadata.authorization_endpoint && metadata.token_endpoint) {
          this.metadata = metadata;
          try {
            localStorage.setItem(this._metadataCacheKey, JSON.stringify({
              meta: metadata, issuer: this.config.issuer, __fetchedAt: Date.now()
            }));
          } catch (_) {}
          return metadata;
        }
      } catch (err) {
        lastError = err;
      }
    }

    // 全部抓失敗：只要有舊快取就用（過期也用），別讓網路抖動變成「請重新登入」。
    if (cached) {
      this.metadata = cached.meta;
      return cached.meta;
    }

    throw lastError || new Error("OIDC discovery failed");
  },

  async _getEndpoints() {
    const metadata = await this._fetchMetadata();
    return {
      authorizationEndpoint: metadata.authorization_endpoint,
      tokenEndpoint: metadata.token_endpoint,
      endSessionEndpoint: metadata.end_session_endpoint || metadata.logout_endpoint || this._joinUrl(this.config.issuer, "auth/logout")
    };
  },

  _generateCodeVerifier() {
    const bytes = new Uint8Array(32);
    window.crypto.getRandomValues(bytes);
    return this._base64urlencode(bytes);
  },

  _sha256(plain) {
    return window.crypto.subtle.digest("SHA-256", new TextEncoder().encode(plain));
  },

  _base64urlencode(buffer) {
    let str = "";
    const bytes = new Uint8Array(buffer);
    for (let i = 0; i < bytes.byteLength; i += 1) str += String.fromCharCode(bytes[i]);
    return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },

  async _generateCodeChallenge(verifier) {
    return this._base64urlencode(await this._sha256(verifier));
  },

  _parseJwt(token) {
    try {
      const base64Url = token.split(".")[1];
      if (!base64Url) return null;
      const base64 = base64Url.replace(/-/g, "+").replace(/_/g, "/");
      const jsonPayload = decodeURIComponent(
        atob(base64)
          .split("")
          .map(char => "%" + ("00" + char.charCodeAt(0).toString(16)).slice(-2))
          .join("")
      );
      return JSON.parse(jsonPayload);
    } catch (err) {
      console.error("Failed to parse JWT:", err);
      return null;
    }
  },

  _getRedirectUri() {
    return window.location.origin + "/";
  },

  _cleanCallbackUrl() {
    const url = new URL(window.location.href);
    [
      "code",
      "state",
      "error",
      "error_description",
      "scope",
      "iss",
      "auth_continuation",
      "auth_bridge_attempted",
      "openExternalBrowser",
      "version",
      "flow_id"
    ].forEach((key) => url.searchParams.delete(key));

    const urlSearch = url.search;
    const cleanUrl = `${url.origin}${url.pathname}${urlSearch}${url.hash}`;
    window.history.replaceState({}, document.title, cleanUrl);
  },

  _clearStoredTokens() {
    localStorage.removeItem(this.keys.accessToken);
    localStorage.removeItem(this.keys.idToken);
    localStorage.removeItem(this.keys.refreshToken);
    localStorage.removeItem(this.keys.expiresAt);
    localStorage.removeItem(this.keys.memberContext);
    localStorage.removeItem(this.keys.supabaseAccessToken);
    localStorage.removeItem(this.keys.supabaseExpiresAt);
    localStorage.removeItem(this.keys.supabaseProfile);
    localStorage.removeItem("nlc_edge_session_expires_at");
    localStorage.removeItem("nlc_profile_locked_fields");
    // NOTE: active_reading_plans / reading_logs / selected_plan_key are intentionally
    // NOT cleared here — they belong to user data, not auth tokens.
    // They are only cleared on explicit logout() to avoid wiping local cache
    // when a token refresh fails (e.g. on Android bridge re-auth).
  },

  _getFlowItem(key) {
    return sessionStorage.getItem(key) || localStorage.getItem(key);
  },

  _setFlowItem(key, value) {
    sessionStorage.setItem(key, value);
    localStorage.setItem(key, value);
  },

  _clearFlowState() {
    [
      this.keys.state,
      this.keys.verifier,
      this.keys.nonce,
      this.keys.continuation,
      this.keys.continuationVersion,
      this.keys.flowId,
      this.keys.planRecoveryFlow,
      this.keys.flowStartedAt
    ].forEach((key) => {
      sessionStorage.removeItem(key);
      localStorage.removeItem(key);
    });
  },

  _normalizeAuthContinuationInput(input = {}) {
    const parsedInput =
      typeof input === "string"
        ? parseAuthContinuation(input)
        : (typeof input === "object" && input !== null ? input : {});

    if (parsedInput && parsedInput.version === AUTH_POLICY_VERSION && parsedInput.flowId) {
      return {
        version: AUTH_POLICY_VERSION,
        intent: parsedInput.intent,
        returnTo: cleanReturnTo(parsedInput.returnTo || "/"),
        target: parsedInput.target,
        flowId: parsedInput.flowId
      };
    }

    const continuationFromQuery = parseContinuationFromSearchParams(window.location.search);
    if (continuationFromQuery) {
      return continuationFromQuery;
    }

    try {
      return createAuthContinuation({
        intent: typeof parsedInput.intent === "string" ? parsedInput.intent : "login",
        returnTo: typeof input === "string" ? input : parsedInput.returnTo || "/",
        target: parsedInput.target
      });
    } catch {
      return createAuthContinuation({ intent: "login", returnTo: "/" });
    }
  },

  _resetAppAuthState() {
    state.currentUser = {
      name: "",
      great_region: "",
      pastoral_zone: "",
      small_group: "",
      role_id: "10000000-0000-4000-8000-000000000001",
      role_definition: null,
      chapters_read: 0,
      plan_progress: 0,
      streak: 0,
      last_read: null,
      member_context_synced_at: "",
      member_context_sync_attempted_at: "",
      member_context_sync_status: "",
      member_context_sync_error: "",
      member_context_contract_version: "",
      member_context_membership_lifecycle_state: "",
      member_context_placement_state: "",
      member_context_placement_workflow_state: "",
      member_context_has_required_placement: "",
      member_context_required_action: "",
      member_context_required_action_url: ""
    };
    state.readingLogs = [];
    state.readingLogScope = null;
    state.readingLogDigest = null;
    state.activePlans = [];
    state.activePlan = null;
    state.currentProfileId = null;
    state.profileLockedFields = [];
    state.supabase?.invalidateReads?.();
    if (typeof db !== "undefined" && typeof db.clearLeaderboardCache === "function") db.clearLeaderboardCache();
    if (typeof db !== "undefined" && typeof db.resetOrgStructure === "function") {
      db.resetOrgStructure();
    }
  },

  _showMessage(message) {
    if (typeof showToast === "function") showToast(message);
    else alert(message);
  },

  // Fired when getValidAccessToken() has given up (tokens already cleared, app
  // auth state reset). Lets the app surface the login card right away instead of
  // waiting for the next foreground. Best-effort — never let this throw.
  _signalSessionExpired() {
    try {
      if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
        window.dispatchEvent(new CustomEvent("auth:session-expired"));
      }
    } catch (_) { /* noop */ }
  },

  _addBrowserLaunchTransportParams(targetUrl) {
    try {
      const url = new URL(targetUrl, window.location.origin);
      url.searchParams.set("openExternalBrowser", "1");
      return url.toString();
    } catch {
      return targetUrl;
    }
  },

  _buildBridgeUrl(continuation, authEnvironment) {
    const base = new URL(window.location.href);
    const cleanUrl = new URL(base.pathname + base.hash, base.origin);
    for (const [name, value] of base.searchParams.entries()) {
      if (["code", "state", "error", "error_description", "openExternalBrowser", "auth_bridge_attempted", "auth_continuation", "version"].includes(name)) {
        continue;
      }
      cleanUrl.searchParams.append(name, value);
    }

    cleanUrl.searchParams.set("auth_bridge_attempted", "1");
    cleanUrl.searchParams.set("auth_continuation", continuation || "");
    cleanUrl.searchParams.set("version", String(typeof AUTH_POLICY_VERSION !== "undefined" ? AUTH_POLICY_VERSION : "1"));

    return this._addBrowserLaunchTransportParams(cleanUrl.toString());
  },

  _isIntentOpenRecommended(authEnvironment) {
    return !!(authEnvironment && authEnvironment.platform === "android" && authEnvironment.decision === "bridge");
  },

  // Build an Android Intent URL that opens the target URL in the device's default browser.
  _externalBrowserIntentUrl(targetUrl) {
    const url = new URL(targetUrl);
    const scheme = url.protocol.replace(":", "");
    const fallback = encodeURIComponent(targetUrl);
    return `intent://${url.host}${url.pathname}${url.search}${url.hash}` +
      `#Intent;scheme=${scheme};action=android.intent.action.VIEW;` +
      `category=android.intent.category.BROWSABLE;` +
      `S.browser_fallback_url=${fallback};end`;
  },

  // Build a list of intent URLs to try in order, from most-specific to least-specific.
  _externalBrowserIntentFallbacks(targetUrl) {
    const url = new URL(targetUrl);
    const scheme = url.protocol.replace(":", "");
    const path = `${url.host}${url.pathname}${url.search}${url.hash}`;
    const fallback = encodeURIComponent(targetUrl);
    const base = `#Intent;scheme=${scheme};S.browser_fallback_url=${fallback};`;
    return [
      `intent://${path}${base}action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;end`,
      `intent://${path}${base}package=com.android.chrome;end`,
      `intent://${path}${base}package=com.sec.android.app.sbrowser;end`,
      `intent://${path}${base}package=org.mozilla.firefox;end`,
    ];
  },

  _startSystemBrowserTransition(continuation, authEnvironment) {
    const bridgeUrl = this._buildBridgeUrl(continuation || "", authEnvironment);

    // Standard HTTPS navigation with openExternalBrowser=1.
    // Standard https:// URLs do NOT trigger iOS "此網站正在嘗試開啟外部應用程式" system dialogs.
    // LINE on both iOS and Android natively catches openExternalBrowser=1 and opens Safari/Chrome.
    window.location.href = bridgeUrl;
  },

  showEmbeddedBrowserAuthDialog(authEnvironment, continuation) {
    const safeContinuation = this._normalizeAuthContinuationInput(continuation);
    const serializedContinuation = serializeAuthContinuation(safeContinuation);
    this._setFlowItem(this.keys.continuation, serializedContinuation);

    // Update status on the login page button itself — keep user on clean login page
    const gateBtn = document.getElementById("btn-gate-nlc-login");
    if (gateBtn) {
      gateBtn.disabled = true;
      gateBtn.textContent = "正在開啟瀏覽器...";
    }

    // Immediately perform clean HTTPS redirect without any modal popups or custom scheme dialogs
    this._startSystemBrowserTransition(serializedContinuation, authEnvironment);
  },


  _failCallback(message, detail) {
    if (detail) console.error("%s", message, detail);
    this._clearFlowState();
    this._clearStoredTokens();
    this._resetAppAuthState();
    this._cleanCallbackUrl();
    if (typeof db !== "undefined" && db.updateAuthUI) db.updateAuthUI(null);
    this._showMessage(message || "\u6559\u6703\u7cfb\u7d71\u767b\u5165\u5931\u6557\uff0c\u8acb\u91cd\u65b0\u767b\u5165\u3002");
    return true;
  },

  _applyTokenProfileFallback() {
    const payload = this._parseJwt(localStorage.getItem(this.keys.idToken) || "");
    if (!payload) return;
    const name = (typeof getDisplayName === "function"
      ? getDisplayName(payload.name || payload.nickname || payload.preferred_username || payload.email || "")
      : String(payload.name || payload.nickname || payload.preferred_username || payload.email || "").trim()) || "";
    state.currentUser.name = name;
    state.currentUser.role_id = state.currentUser.role_id || "10000000-0000-4000-8000-000000000001";
    state.currentUser.role_definition = state.currentUser.role_definition || getRoleDefinition(state.currentUser.role_id);
  },

  async resetLocalLogin() {
    this._clearFlowState();
    this._clearStoredTokens();
    this._resetAppAuthState();
    localStorage.removeItem("nlc_supabase_access_token");
    localStorage.removeItem("nlc_supabase_expires_at");
    localStorage.removeItem("nlc_supabase_profile");
    localStorage.removeItem("nlc_edge_session_expires_at");
    if (typeof state !== "undefined") {
      state.currentProfileId = null;
      if (state.supabaseConfig && typeof db !== "undefined" && db.createSupabaseClient) {
        state.supabase = db.createSupabaseClient();
      }
    }
    try {
      if (window.caches) {
        const keys = await caches.keys();
        await Promise.all(keys.filter(key =>
          // Only clear runtime caches (API responses) and legacy church-bible prefix.
          // Static app shell caches (newlife-bible-static-*) are intentionally preserved:
          // SW version management (cleanup on activate) handles static cache invalidation
          // when a new build is deployed. Clearing static cache here forces a full
          // re-download of all JS/CSS/icons on every login, which harms offline experience.
          key.startsWith("newlife-bible-runtime-") ||
          key.startsWith("church-bible-")
        ).map(key => caches.delete(key)));
      }
    } catch (err) {
      console.warn("Could not clear app caches", err);
    }
  },

  _consumeSignInPrompt() {
    try {
      const prompt = localStorage.getItem(SIGN_IN_PROMPT_KEY) || "";
      localStorage.removeItem(SIGN_IN_PROMPT_KEY);
      return prompt === "login" ? prompt : "";
    } catch (_) {
      return "";
    }
  },

  _navigateToAuthorization(url) {
    window.location.href = url;
  },

  async startInteractiveLogin(continuation) {
    clearPageLoginError();
    const signInPrompt = this._consumeSignInPrompt();
    if (this.isAppLoginAvailable()) {
      // #738：新登入。LINE／FB 內建瀏覽器在這之前已由 authLaunch 擋下、請會友改用瀏覽器開啟。
      const safeContinuation = this._normalizeAuthContinuationInput(continuation);
      // 會友自己按登入：上次沒撤銷成功的登出不用再補（登入會換一個新的伺服器 session）
      clearPendingLogout(localStorage);
      this._clearFlowState();
      this._setFlowItem(this.keys.flowStartedAt, String(Date.now()));
      this._navigateToAuthorization(buildLoginUrl(safeContinuation.returnTo || "/", { prompt: signInPrompt }));
      return;
    }
    try {
      await this.resetLocalLogin();
      if (!this.config.clientId) {
        console.error("NLC OIDC clientId is missing. Set NLC_CLIENT_ID and rebuild config.js.");
        alert("\u6559\u6703\u7cfb\u7d71\u767b\u5165\u5c1a\u672a\u5b8c\u6210\u8a2d\u5b9a\uff0c\u8acb\u806f\u7d61\u7ba1\u7406\u54e1\u3002");
        return;
      }

      await this._redirectToAuthorization(continuation, { prompt: signInPrompt });
    } catch (err) {
      console.error("Logto login redirect failed:", err);
      this._showMessage("\u7121\u6cd5\u958b\u555f\u6559\u6703\u7cfb\u7d71\u767b\u5165\uff0c\u8acb\u91cd\u8a66\u3002");
    }
  },

  async _redirectToAuthorization(continuation, { prompt = "", nonce = "", planRecovery = false, maxAge = null } = {}) {
    clearPageLoginError();
    const safeContinuation = this._normalizeAuthContinuationInput(continuation);
    const stateVal = this._generateCodeVerifier();
    const verifierVal = this._generateCodeVerifier();
    const nonceVal = nonce || this._generateCodeVerifier();
    const challenge = await this._generateCodeChallenge(verifierVal);
    if (!/^[0-9A-Z]{26}$/.test(safeContinuation.flowId || "")) {
      safeContinuation.flowId = createAuthContinuation({
        intent: safeContinuation.intent,
        returnTo: safeContinuation.returnTo
      }).flowId;
    }

    const serializedContinuation = serializeAuthContinuation(safeContinuation);

    this._clearFlowState();
    this._setFlowItem(this.keys.state, stateVal);
    this._setFlowItem(this.keys.verifier, verifierVal);
    this._setFlowItem(this.keys.nonce, nonceVal);
    this._setFlowItem(this.keys.continuation, serializedContinuation);
    this._setFlowItem(this.keys.continuationVersion, String(AUTH_POLICY_VERSION));
    this._setFlowItem(this.keys.flowId, safeContinuation.flowId);
    if (planRecovery) this._setFlowItem(this.keys.planRecoveryFlow, "1");
    // #707：找回計畫的登入有自己的取消處理，不記。
    else this._setFlowItem(this.keys.flowStartedAt, String(Date.now()));

    const redirectUri = this._getRedirectUri();
    const endpoints = await this._getEndpoints();
    const authParams = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: this.config.scopes,
      state: stateVal,
      code_challenge: challenge,
      code_challenge_method: "S256",
      nonce: nonceVal
    });
    if (this.config.platformResource) {
      authParams.set("resource", this.config.platformResource);
    }
    // 平常不帶 prompt：會友在其他 NLC App 已登入就直接通過（SSO）。
    // 只有「換回原本的帳號」時帶 prompt=login，否則 Logto 會沿用剛才的登入狀態又進到同一個帳號。
    if (prompt) authParams.set("prompt", prompt);
    if (maxAge !== null) authParams.set("max_age", String(maxAge));

    this._navigateToAuthorization(`${endpoints.authorizationEndpoint}?${authParams}`);
  },

  // #664：驗證舊的登入方式來找回計畫。和一般登入不同：
  //   · 不清本機的登入狀態。會友在 Logto 中途取消、按返回，都要回到原本的狀態。
  //   · nonce 由伺服器發，舊帳號的 id_token 會帶著它，證明這次登入是為了這次找回做的。
  //   · max_age=0 要 Logto 重新登入並在 id_token 放 auth_time，伺服器沒看到新的 auth_time 就拒絕。
  // 失敗就丟例外，由呼叫端（js/plan-recovery.mjs）顯示訊息。
  async startPlanRecoveryLogin({ nonce } = {}) {
    if (!this.config.clientId || !nonce) throw new Error("plan_recovery_login_unavailable");
    try {
      localStorage.removeItem(SIGN_IN_PROMPT_KEY);
    } catch (_) {}
    await this._redirectToAuthorization({ intent: "login", returnTo: "/" }, { prompt: "login", maxAge: 0, nonce, planRecovery: true });
  },

  // 這次登入回來的結果：signed_in（拿到舊方式的 token，還沒存）／cancelled／null（不是找回流程）。
  // 兩種結果本機的登入都沒動：舊方式的 token 只放記憶體，會友按「確認找回」而且成功了才存。
  // 取消、失敗、重新整理或離開，它就消失了，會友還是原本的登入狀態。
  _planRecoveryOutcome: null,
  _planRecoveryHeldTokens: null,

  consumePlanRecoveryOutcome() {
    const outcome = this._planRecoveryOutcome;
    this._planRecoveryOutcome = null;
    return outcome;
  },

  takePlanRecoveryTokens() {
    const tokens = this._planRecoveryHeldTokens;
    this._planRecoveryHeldTokens = null;
    return tokens;
  },

  // 已經找回了：換成舊方式的 token。先清掉再存，否則回應沒帶 refresh token 時，
  // 新的 access token 會配到上一個登入的 refresh token。
  // #738：用新登入的裝置，伺服器的 session 還指著被合併掉的帳號——先撤銷它、關掉新登入，
  // 重新開機時用找回的帳號悄悄升級（/api/auth/login，Logto 那邊剛用找回的帳號登入過）。
  async commitPlanRecoveryTokens(tokens) {
    if (this.isAppSessionActive()) {
      this.deactivateAppSession();
      if (await postAuthLogout()) clearPendingLogout(localStorage);
      else setPendingLogout(localStorage);
    }
    // 之前升級失敗的退避、這個分頁「導過了」都不算數：要用找回的帳號重新升級
    clearSilentUpgradeMarker(localStorage);
    try { sessionStorage.removeItem(SILENT_UPGRADE_GUARD_KEY); } catch (_) {}
    this._clearStoredTokens();
    this._saveTokens(tokens);
  },

  // 會友沒回來就放棄了（按返回、關掉重開）：清掉這次的登入流程，token 沒動過。
  clearPlanRecoveryFlow() {
    if (this._getFlowItem(this.keys.planRecoveryFlow)) this._clearFlowState();
  },

  // 找回流程的登入失敗或取消：和 _failCallback 不同，不清 token，會友還是原本的登入狀態。
  _failPlanRecoveryCallback(detail) {
    if (detail) console.warn("Plan recovery sign-in did not complete", detail);
    this._clearFlowState();
    this._cleanCallbackUrl();
    this._planRecoveryOutcome = "cancelled";
    return true;
  },

  async login(options = {}) {
    return this.startInteractiveLogin(options);
  },

  async continueFromContinuation(continuation) {
    await this.startInteractiveLogin(continuation);
  },

  async maybeResumeInteractiveAuthFromBridge() {
    const continuation = parseContinuationFromSearchParams(window.location.search);
    if (!continuation) return false;

    const continuationFromLocation = continuation;
    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.has("code") || urlParams.has("state") || urlParams.has("error")) {
      return false;
    }

    if (!continuation) return false;
    const environment = detectAuthenticationEnvironment();
    if (shouldGateInteractiveAuth(environment, { authEnvironmentAcknowledged: false })) {
      this.showEmbeddedBrowserAuthDialog(environment, continuationFromLocation);
      return false;
    }

    return this.startInteractiveLogin(continuationFromLocation);
  },

  async handleCallback() {
    const planRecovery = !!this._getFlowItem(this.keys.planRecoveryFlow);
    const fail = (message, detail) => planRecovery
      ? this._failPlanRecoveryCallback(detail)
      : this._failCallback(message, detail);
    const urlParams = new URLSearchParams(window.location.search);
    const code = urlParams.get("code");
    const stateVal = urlParams.get("state");
    const authError = urlParams.get("error");
    const authErrorDescription = urlParams.get("error_description");

    if (authError) {
      return fail("\u6559\u6703\u7cfb\u7d71\u767b\u5165\u5931\u6557\uff1a" + (authErrorDescription || authError), { authError, authErrorDescription });
    }

    if (!code && !stateVal) return false;
    if (!code || !stateVal) return fail("\u6559\u6703\u7cfb\u7d71\u767b\u5165\u8cc7\u6599\u4e0d\u5b8c\u6574\uff0c\u8acb\u91cd\u65b0\u767b\u5165\u3002", { code: !!code, state: !!stateVal });

    const savedState = this._getFlowItem(this.keys.state);
    if (!savedState || savedState !== stateVal) {
      return fail("\u767b\u5165\u9a57\u8b49\u5df2\u904e\u671f\uff0c\u8acb\u91cd\u65b0\u767b\u5165\u3002", { savedState: !!savedState, callbackState: !!stateVal });
    }

    const verifier = this._getFlowItem(this.keys.verifier);
    if (!verifier) return fail("\u767b\u5165\u9a57\u8b49\u8cc7\u6599\u907a\u5931\uff0c\u8acb\u91cd\u65b0\u767b\u5165\u3002");

    const nonce = this._getFlowItem(this.keys.nonce);
    if (!nonce) return fail("\u767b\u5165\u9a57\u8b49\u6c92\u6709\u6240\u9700\u7684\u76f8\u95dc\u8cc7\u8a0a\uff0c\u8acb\u91cd\u65b0\u767b\u5165\u3002");

    // 登入成功後跳回原本那一頁（例如批改頁 /grade.html?paper=…&attempt=…），
    // 而不是永遠停在首頁——continuation 在 startInteractiveLogin() 存的 returnTo
    // 就是為了這一刻。換 token 前先讀出來：finally 會清掉登入流程暫存。
    const continuation = parseAuthContinuation(this._getFlowItem(this.keys.continuation));
    const returnTo = continuation && continuation.returnTo;

    loader.show("\u6b63\u5728\u5b8c\u6210\u6559\u6703\u7cfb\u7d71\u767b\u5165...");
    try {
      // 換 token 用軟逾時（#415）：等太久就先顯示登入卡，但請求繼續跑——
      // 登入碼只能用一次，中斷後重送一定失敗。晚到的成功結果照樣存 token，再重新進入。
      const exchange = this._exchangeAuthorizationCode({ code, verifier, nonce, hold: planRecovery });
      const result = await withSoftTimeout(exchange, TOKEN_SOFT_TIMEOUT_MS, { timedOut: true });
      if (result.timedOut) {
        // 找回流程不等晚到的結果：拿到也不用，畫面上說的「沒有變動」才是真的。
        if (!planRecovery) exchange.then((late) => {
          if (!late || !late.ok) return;
          const target = returnTo && returnTo !== "/" ? returnTo : "/" + window.location.hash;
          this._enterAfterLateLogin(target);
        }).catch(() => {});
        return fail("\u6559\u6703\u7cfb\u7d71\u56de\u61c9\u8f03\u6162\uff0c\u5b8c\u6210\u5f8c\u6703\u81ea\u52d5\u9032\u5165\uff1b\u4e5f\u53ef\u4ee5\u91cd\u65b0\u767b\u5165\u3002", { tokenExchange: "timed_out" });
      }
      if (result.error) throw result.error;
      if (!result.ok) {
        return fail("\u767b\u5165\u9a57\u8b49\u5931\u6557\uff0c\u8acb\u91cd\u65b0\u767b\u5165\u3002", result.detail);
      }

      this._cleanCallbackUrl();
      if (planRecovery) {
        this._planRecoveryHeldTokens = result.tokens;
        this._planRecoveryOutcome = "signed_in";
      } else {
        this._applyTokenProfileFallback();
        this._showMessage("\u6559\u6703\u7cfb\u7d71\u767b\u5165\u6210\u529f\u3002");
      }
      if (returnTo && returnTo !== "/" && returnTo !== window.location.pathname + window.location.search) {
        window.location.replace(returnTo);
        return true;
      }
      return true;
    } catch (err) {
      return fail("\u6559\u6703\u7cfb\u7d71\u767b\u5165\u5931\u6557\uff0c\u8acb\u91cd\u65b0\u767b\u5165\u3002", err);
    } finally {
      this._clearFlowState();
      loader.hide();
    }
  },

  _enterAfterLateLogin(target) {
    window.location.replace(target);
  },

  // 用登入碼換 token。不論呼叫端等不等，這個 promise 都會跑完：成功就存 token。
  // 回傳 { ok: true } / { ok: false, detail }（驗證失敗）/ { error }（網路或伺服器錯誤），不丟例外。
  // hold：找回流程（#664）不存 token，放在回傳值裡（{ ok: true, tokens }），由 handleCallback 留在記憶體。
  async _exchangeAuthorizationCode({ code, verifier, nonce, hold = false }) {
    try {
      const endpoints = await this._getEndpoints();
      const tokenParams = {
        grant_type: "authorization_code",
        code,
        redirect_uri: this._getRedirectUri(),
        client_id: this.config.clientId,
        code_verifier: verifier
      };
      if (this.config.platformResource) {
        tokenParams.resource = this.config.platformResource;
      }

      const response = await fetchWithTimeout(endpoints.tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(tokenParams)
      }, TOKEN_HARD_TIMEOUT_MS);

      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        return { error: new Error(`Token exchange failed: ${response.status} ${response.statusText}${errorText ? " - " + errorText : ""}`) };
      }

      const data = await response.json();
      const idPayload = this._parseJwt(data.id_token || "");
      if (!idPayload || idPayload.nonce !== nonce) {
        return {
          ok: false,
          detail: { missingIdToken: !data.id_token, expectedNonce: !!nonce, hasPayload: !!idPayload }
        };
      }

      if (hold) return { ok: true, tokens: data };
      this._saveTokens(data);
      return { ok: true };
    } catch (error) {
      return { error };
    }
  },

  _saveTokens(tokenResponse) {
    if (tokenResponse.access_token) localStorage.setItem(this.keys.accessToken, tokenResponse.access_token);
    if (tokenResponse.id_token) localStorage.setItem(this.keys.idToken, tokenResponse.id_token);
    if (tokenResponse.refresh_token) localStorage.setItem(this.keys.refreshToken, tokenResponse.refresh_token);
    if (tokenResponse.expires_in) {
      localStorage.setItem(this.keys.expiresAt, String(Date.now() + tokenResponse.expires_in * 1000));
    }
    this.scheduleProactiveRefresh();
  },

  _proactiveRefreshTimer: null,

  // Keeps the access token refreshed slightly ahead of its real expiry so an
  // app left open — but idle, with nothing triggering the usual
  // reactive refresh-on-401 path — never silently drifts into an expired
  // token. Only fires while the tab is visible; background tabs can have
  // their timers throttled or fully suspended by the browser, so a
  // visibilitychange listener (registered once, at the bottom of this file)
  // re-arms this every time the tab is foregrounded again, which also covers
  // the case where the scheduled moment was missed entirely while hidden.
  scheduleProactiveRefresh() {
    if (typeof window === "undefined") return;
    if (this._proactiveRefreshTimer) {
      clearTimeout(this._proactiveRefreshTimer);
      this._proactiveRefreshTimer = null;
    }
    const refreshToken = localStorage.getItem(this.keys.refreshToken);
    const expiresAt = parseInt(localStorage.getItem(this.keys.expiresAt) || "0", 10);
    if (!refreshToken || !expiresAt) return;

    // 15 分鐘 token 提前 6 分鐘續（約第 9 分鐘）——留足夠餘裕，續期失敗還有第 2、3 次機會。
    const REFRESH_BUFFER_MS = 6 * 60 * 1000;
    const delay = Math.max(0, expiresAt - Date.now() - REFRESH_BUFFER_MS);

    this._proactiveRefreshTimer = setTimeout(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        // Backgrounded — let the visibilitychange listener re-arm this on
        // return instead of refreshing while nothing is watching.
        return;
      }
      this.refreshTokens().finally(() => this.scheduleProactiveRefresh());
    }, delay);
  },

  // 正在跑的續期本體；跑完才清掉（呼叫端的軟逾時不影響它）。
  _refreshWork: null,

  // 實際打 Logto token 端點。進來前假設已拿到跨情境鎖（或環境沒有 navigator.locks）。
  // startExpiresAt = 呼叫端在搶鎖前看到的到期時間，用來判斷「等鎖期間有沒有別的情境已換好」。
  async _doRefreshOnce(startExpiresAt) {
    // 搶到鎖之後先看 localStorage：另一個分頁 / 測驗滿版頁可能剛換好一張還很新的，
    // 就直接用，不要再拿（可能已被輪替掉的）refresh token 去打 Logto。
    const freshTok = localStorage.getItem(this.keys.accessToken);
    const freshExp = parseInt(localStorage.getItem(this.keys.expiresAt) || "0", 10);
    if (freshTok && freshExp > (startExpiresAt || 0) && Date.now() < freshExp - 90000) {
      this.scheduleProactiveRefresh();
      return true;
    }

    const refreshToken = localStorage.getItem(this.keys.refreshToken);
    if (!refreshToken) return false;

    try {
      const endpoints = await this._getEndpoints();
      const refreshParams = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: this.config.clientId
      });
      if (this.config.platformResource) {
        refreshParams.set("resource", this.config.platformResource);
      }
      // 不帶 scope＝沿用登入時授予的範圍（#627）。第一方應用沒有同意畫面，offline_access
      // 不會被授予，續期時再要它 Logto 會回 400 invalid_scope → 清 token → 每小時被登出。

      // 呼叫端用軟逾時，這裡只設很長的硬上限：真的卡死的請求不能永遠佔著跨分頁鎖。
      const response = await fetchWithTimeout(endpoints.tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: refreshParams
      }, TOKEN_HARD_TIMEOUT_MS);

      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        const refreshError = new Error(`OIDC refresh failed: ${response.status}${errorText ? " - " + errorText : ""}`);
        refreshError.authRejected = [400, 401, 403].includes(response.status);
        throw refreshError;
      }

      this._saveTokens(await response.json());
      return true;
    } catch (err) {
      console.error("Logto token refresh error:", err);
      if (err?.authRejected) {
        // Logto 拒了這張 refresh token。常見假警報：另一個情境剛把它輪替掉、
        // 這個 context 手上的是舊的。鎖內再確認一次——真的有更新的 access token
        // 就當成功，不要清掉登入狀態。
        const afterTok = localStorage.getItem(this.keys.accessToken);
        const afterExp = parseInt(localStorage.getItem(this.keys.expiresAt) || "0", 10);
        if (afterTok && afterExp > (startExpiresAt || 0) && Date.now() < afterExp - 90000) return true;
        // 只清 token，保留身分快照（#417）：它只是顯示用的會員資料、不是憑證。刪掉它
        // 只會讓重新登入回來一定要等 nlc-session 同步完才開畫面。快照記著是哪個
        // Logto 帳號，換人登入時不會被拿來用（js/data/offline-identity.mjs）。
        this._clearStoredTokens();
        return false;
      }
      // Discovery/network failures do not mean the account was rejected.
      // Keep the refresh token so the trusted device can resume when online.
      return null;
    }
  },

  async _runRefreshWork(startExpiresAt) {
    // 跨「所有同源情境」序列化續期：Safari 分頁 + 加到主畫面的 PWA + 測驗滿版頁
    // 不會各自拿 refresh token 去打 Logto、互相把對方輪替掉（登出的最大宗）。
    const locks = (typeof navigator !== "undefined" && navigator.locks && navigator.locks.request)
      ? navigator.locks : null;
    if (locks) {
      try {
        const { acquired, value } = await requestLockWithTimeout(
          locks, "nlc-token-refresh", TOKEN_LOCK_WAIT_MS, () => this._doRefreshOnce(startExpiresAt)
        );
        // 等不到鎖＝別的情境正在續期（或卡住了）。不要拿同一張 refresh token 去搶，
        // 當成「暫時連不上」回 null；那邊換好的新 token 下次就讀得到（#415）。
        return acquired ? value : null;
      } catch (lockErr) {
        console.warn("token-refresh lock unavailable; refreshing without it", lockErr);
      }
    }
    return this._doRefreshOnce(startExpiresAt);
  },

  // 呼叫端最多等 TOKEN_SOFT_TIMEOUT_MS；續期本體不中斷、跑完照樣存新 token（#415）。
  // 本體還在跑時再呼叫，等的是同一個本體，不會再發一次請求。
  async refreshTokens() {
    if (!this._refreshWork) {
      const startExpiresAt = parseInt(localStorage.getItem(this.keys.expiresAt) || "0", 10);
      const work = this._runRefreshWork(startExpiresAt);
      this._refreshWork = work;
      work.then(() => {}, () => {}).then(() => {
        if (this._refreshWork === work) this._refreshWork = null;
      });
    }
    return withSoftTimeout(this._refreshWork, TOKEN_SOFT_TIMEOUT_MS, null);
  },

  isLoggedIn() {
    return this.isAppSessionActive() || this._isLegacyLoggedIn();
  },

  // 舊版 SPA：手上有還沒過期的 access token 或 refresh token。
  _isLegacyLoggedIn() {
    const token = localStorage.getItem(this.keys.accessToken);
    const refreshToken = localStorage.getItem(this.keys.refreshToken);
    const expiresAt = parseInt(localStorage.getItem(this.keys.expiresAt) || "0", 10);
    return (!!token && Date.now() < expiresAt) || !!refreshToken;
  },

  // ── #738 新登入：伺服器保管 session，資料請求用 10 分鐘短效票（#737）──────────
  // 過渡期（到 #739）舊路徑照舊保留：新登入沒開（/api/auth/token 503）或用不了時退回舊的 Logto token。
  _appTicketClient: null,
  _appLoginAvailable: false,

  getAppTicketClient() {
    if (!this._appTicketClient) this._appTicketClient = createAppTicketClient();
    return this._appTicketClient;
  },

  _appSessionMemory: null,
  // localStorage 讀寫出過錯（隱私模式、滿了）時才看記憶體那份。
  // 平常 localStorage 沒有標記就是沒登入（別的分頁登出了，這個分頁也要跟著算登出）。
  _appSessionStorageFailed: false,

  _readAppSession() {
    let raw;
    try {
      raw = localStorage.getItem(APP_SESSION_KEY);
    } catch (_) {
      return this._appSessionMemory;
    }
    if (!raw) return this._appSessionStorageFailed ? this._appSessionMemory : null;
    try {
      const value = JSON.parse(raw);
      return value && typeof value === "object" ? value : null;
    } catch (_) {
      return null;
    }
  },

  isAppSessionActive() {
    return Boolean(this._readAppSession());
  },

  /** 開機確認伺服器 session 有效（db.js）：之後的資料請求都用短效票。 */
  activateAppSession({ profileId = null } = {}) {
    clearPageLoginError();
    const value = { profileId: profileId || null, since: Date.now() };
    this._appSessionMemory = value;
    try {
      localStorage.setItem(APP_SESSION_KEY, JSON.stringify(value));
      this._appSessionStorageFailed = false;
    } catch (_) {
      // 存不了：這頁照樣用票（記憶體），只是下次開機要再問一次
      this._appSessionStorageFailed = true;
    }
    this._appLoginAvailable = true;
    // 舊的 Logto token 立刻清掉：它可能是另一個帳號（悄悄升級時 Logto 登入的是別人），
    // 留著的話票暫時拿不到時會用它送出，畫面是 B、寫進去的是 A。
    this._retireLegacyTokens();
    // 升級成功：退避標記清掉
    clearSilentUpgradeMarker(localStorage);
    // 登入回來了：#707 的「剛才沒有登入成功嗎？」不用再提醒
    this._clearFlowState();
  },

  deactivateAppSession() {
    this._appSessionMemory = null;
    try { localStorage.removeItem(APP_SESSION_KEY); } catch (_) {}
    if (this._appTicketClient) this._appTicketClient.clear();
  },

  /** 新登入（/api/auth/login）能不能用：開機時問 /api/auth/token 得知（db.js 設定）。 */
  setAppLoginAvailable(available) {
    this._appLoginAvailable = Boolean(available);
  },

  isAppLoginAvailable() {
    return this._appLoginAvailable || this.isAppSessionActive();
  },

  /** 用短效票跟 Edge Function 同步成功（db.js）：保險起見再清一次舊版的 Logto token。 */
  retireLegacyTokens() {
    if (!this.isAppSessionActive()) return;
    this._retireLegacyTokens();
  },

  // 舊版的 Logto token 用不到了：清掉、停掉主動續期。
  _retireLegacyTokens() {
    for (const key of LEGACY_TOKEN_KEYS) {
      try { localStorage.removeItem(key); } catch (_) {}
    }
    if (this._proactiveRefreshTimer) {
      clearTimeout(this._proactiveRefreshTimer);
      this._proactiveRefreshTimer = null;
    }
  },

  /**
   * Edge Function 回 app_ticket_not_configured（它還不收票）：關掉新登入、記下「新登入沒開」
   * （開機先不問，免得每次啟用又被擋）。回傳 true＝本來就不是新登入、手上的舊 token 可以重送；
   * 用新登入時舊 token 已經清了（也可能不是同一個人），回 false，請會友用舊方式重新登入。
   */
  handleAppTicketUnsupported() {
    const wasActive = this.isAppSessionActive();
    this.deactivateAppSession();
    this._appLoginAvailable = false;
    rememberNewLoginOff(localStorage);
    return !wasActive && this._isLegacyLoggedIn();
  },

  /** 用來比對身分快照、資料層 client 的身分：新登入用 profile id，舊版用 Logto sub。 */
  getIdentitySubject() {
    const appSession = this._readAppSession();
    if (appSession) return appSession.profileId ? `profile:${appSession.profileId}` : null;
    return this.getLogtoSubject();
  },

  // 回傳短效票；不能用時丟錯，跟舊路徑一樣：
  // 連不上 → OFFLINE_AUTH_UNAVAILABLE（離線讀，不叫登入）；伺服器說登出 → 登入過期（顯示登入卡）。
  // 用新登入時一律不退回舊的 Logto token：它可能是另一個帳號（啟用時已清掉）。
  async _getAppTicketBearer(forceRefresh) {
    const client = this.getAppTicketClient();
    let result = await client.getTicket({ force: forceRefresh });
    // 跟舊路徑一樣，暫時拿不到時退避再試兩次（大測驗大家同時送出時不要剛好失敗）
    for (let i = 0; !result.ok && result.reason === "unavailable" && i < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2000 * (i + 1)));
      result = await client.getTicket();
    }
    if (result.ok) {
      this._appLoginAvailable = true;
      return result.ticket;
    }
    if (result.reason === "unavailable") {
      const offlineError = new Error("目前無法連線驗證登入狀態。");
      offlineError.code = "OFFLINE_AUTH_UNAVAILABLE";
      throw offlineError;
    }
    // signed_out：伺服器的 session 沒了（401 也證明新登入開著，重新登入走新登入）；
    // not_configured：新登入被關掉了，重新登入走舊的 Logto 登入。
    this.deactivateAppSession();
    this._appLoginAvailable = result.reason === "signed_out";
    if (result.reason === "not_configured") rememberNewLoginOff(localStorage);
    this._resetAppAuthState();
    this._signalSessionExpired();
    throw createSessionExpiredError();
  },

  async getValidAccessToken(forceRefresh = false) {
    if (this.isAppSessionActive()) return this._getAppTicketBearer(forceRefresh);
    const token = localStorage.getItem(this.keys.accessToken);
    const refreshToken = localStorage.getItem(this.keys.refreshToken);
    const expiresAt = parseInt(localStorage.getItem(this.keys.expiresAt) || "0", 10);
    // 120 秒 skew（原本 60）：續期來回在 3G 上可能 > 60 秒、廉價 Android 時鐘也常偏差。
    const CLOCK_SKEW_MS = 120000;
    const shouldRefresh = forceRefresh || !token || Date.now() > expiresAt - CLOCK_SKEW_MS;

    if (forceRefresh && !refreshToken && token && Date.now() < expiresAt - CLOCK_SKEW_MS) {
      console.warn("force_refresh_without_refresh_token: using still-valid Logto access token.");
      return token;
    }

    if (shouldRefresh) {
      let refreshed = await this.refreshTokens();
      // 續期回 null＝網路 / 尖峰把 Logto 續期端點打爆（不是帳號被拒）。
      // 固定時段開放的大測驗，所有人 token 會同時到期、同時打續期端點，
      // 立刻放棄就會讓「送出當下」剛好失敗。短暫退避後再試 2 次。
      // 上一次續期還沒跑完（軟逾時先回來了）就不再重試：重試只會再等同一個請求。
      for (let i = 0; refreshed === null && i < 2 && !this._refreshWork; i++) {
        await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
        refreshed = await this.refreshTokens();
      }
      if (refreshed === null) {
        const offlineError = new Error("目前無法連線驗證登入狀態。");
        offlineError.code = "OFFLINE_AUTH_UNAVAILABLE";
        throw offlineError;
      }
      if (!refreshed) {
        // refreshTokens() 回 false＝Logto 明確拒絕了這份 refresh token。
        // 但常見的假警報：**另一個分頁 / 獨立測驗頁剛把 refresh token 輪替掉**，
        // 這個 context 手上的是舊的、被拒屬正常。先重讀 localStorage——
        // 若別處已換好還沒過期的 access token，直接用，不要清掉登入狀態
        // （清掉會讓 app.js 的健康檢查偵測到 !currentUser.name → 再 loadUserData → 迴圈）。
        const sharedToken = localStorage.getItem(this.keys.accessToken);
        const sharedExp = parseInt(localStorage.getItem(this.keys.expiresAt) || "0", 10);
        if (sharedToken && sharedToken !== token && Date.now() < sharedExp - 30000) {
          return sharedToken;
        }
        // 給另一個 context 一點時間完成輪替，再試最後一次
        await new Promise((r) => setTimeout(r, 1500));
        if (await this.refreshTokens()) {
          const t2 = localStorage.getItem(this.keys.accessToken);
          if (t2) return t2;
        }
        this._clearStoredTokens();
        this._resetAppAuthState();
        this._signalSessionExpired();
        throw createSessionExpiredError();
      }
    }

    const nextToken = localStorage.getItem(this.keys.accessToken);
    if (!nextToken) {
      this._signalSessionExpired();
      throw createSessionExpiredError();
    }
    if (this.config.platformResource && nextToken.split(".").length !== 3) {
      console.warn(
        "Logto access token is not a JWT. Platform API requires resource=",
        this.config.platformResource,
        "at login/refresh."
      );
    }
    return nextToken;
  },

  getLogtoSubject() {
    const payload = this._parseJwt(localStorage.getItem(this.keys.idToken) || "");
    return payload ? payload.sub : null;
  },

  _getTokenClientId(token) {
    const payload = this._parseJwt(token || "");
    if (!payload) return "";
    const aud = Array.isArray(payload.aud) ? payload.aud[0] : payload.aud;
    return payload.azp || payload.client_id || aud || "";
  },

  _finishLocalLogout() {
    const cleanUrl = window.location.origin + window.location.pathname;
    window.location.replace(cleanUrl);
  },

  // 上一個登入者留在這台裝置的資料。登出時清；找回計畫成功、換到舊的登入方式時也清（#664）。
  async clearAccountLocalData() {
    localStorage.removeItem("active_reading_plans");
    localStorage.removeItem("reading_logs");
    localStorage.removeItem("reading_log_digest");
    localStorage.removeItem("reading_log_scope");
    localStorage.removeItem("selected_plan_key");
    localStorage.removeItem("offline_trusted_identity");
    // 螢光筆是本機優先合併（見 db.js loadUserData）——不清掉的話，同一台裝置
    // 換下一個人登入時,上一位的螢光筆記錄會被當成「我自己還沒同步的修改」
    // 留著，顯示出不是自己的紀錄，編輯到還會用新帳號把它寫回伺服器。
    localStorage.removeItem("bible_highlights");
    localStorage.removeItem("bible_highlight_timestamps");
    localStorage.removeItem("bible_highlights_owner");
    // 開機快照（#630）：下一個登入的人不能先看到這個人的首頁
    try { await window.db?.clearBootSnapshot?.(); } catch (_) {}
    try { sessionStorage.removeItem("plan_elig_hub_verified"); } catch (_) {}
    try { localStorage.removeItem("plan_elig_hub_verified"); } catch (_) {}
  },

  async logout() {
    clearPageLoginError();
    // #738：伺服器的 session 也要撤銷、cookie 清掉，否則下次開機 /api/auth/session 還是 signed_in。
    // 盡力而為（沒有 /api/auth 的本機開發、離線都不擋登出）。
    const serverLogout = postAuthLogout();
    this.deactivateAppSession();
    this._clearStoredTokens();
    this._clearFlowState();
    this._resetAppAuthState();
    // Explicitly clear user data cache only on intentional logout
    await this.clearAccountLocalData();

    if (typeof state !== "undefined" && state.supabase && state.supabase.auth && typeof state.supabase.auth.signOut === "function") {
      try {
        await state.supabase.auth.signOut();
      } catch (err) {
        console.warn("Supabase signOut failed during logout:", err);
      }
    }

    try {
      if (window.caches) {
        const keys = await caches.keys();
        await Promise.all(keys.filter(key => key.startsWith("newlife-bible-") || key.startsWith("church-bible-")).map(key => caches.delete(key)));
      }
    } catch (err) {
      console.warn("Could not clear app caches during logout", err);
    }

    // 伺服器沒撤銷成功（離線、逾時）：cookie 還在，記下來，下次開機先補送登出、成功前不自動登入
    if (await serverLogout) clearPendingLogout(localStorage);
    else setPendingLogout(localStorage);
    this._finishLocalLogout();
  },

  // #615：會友用錯登入方式、進到新開的空帳號時，提示卡的「登出，改用原本的方式登入」。
  // 這裡的 logout 只清本機，Logto 那邊仍是登入狀態，所以標記下一次登入要顯示 Logto 登入頁。
  async logoutToSwitchAccount() {
    try {
      localStorage.setItem(SIGN_IN_PROMPT_KEY, "login");
    } catch (_) {
      // 存不了就照一般登出
    }
    await this.logout();
  }
};

window.auth = auth;

if (typeof document !== "undefined") {
  // Re-arm the proactive refresh timer whenever the tab regains focus —
  // background tabs can have setTimeout throttled or fully suspended, so the
  // originally scheduled firing may never actually happen while hidden.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") auth.scheduleProactiveRefresh();
  });
}
