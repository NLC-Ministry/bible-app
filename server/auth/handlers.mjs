// #736 /api/auth/* 的處理邏輯。api/auth/*.mjs 只是把 Vercel 的請求轉進來；
// 相依（設定、fetch、資料表、時間）都可注入，測試不用打真的 Logto／Supabase。
import { readAuthConfig } from "./config.mjs";
import {
  FLOW_COOKIE,
  FLOW_MAX_AGE_SEC,
  SESSION_COOKIE,
  clearCookie,
  decodeFlow,
  encodeFlow,
  parseCookies,
  serializeCookie
} from "./cookies.mjs";
import { decryptSecret, encryptSecret, parseEncKey, pkceChallenge, randomToken, sha256Hex } from "./crypto.mjs";
import {
  callNlcSession,
  decideSessionState,
  memberSnapshotIsStale,
  pickMemberSnapshot
} from "./member.mjs";
import {
  buildAuthorizeUrl,
  exchangeCode,
  getDiscovery,
  refreshTokens,
  revokeRefreshToken,
  verifyIdToken
} from "./oidc.mjs";
import { createSessionStore } from "./store.mjs";
import { loadTicketSigner } from "./ticket.mjs";

// 前端呼叫 JSON 端點時一定要帶的自訂標頭（RFC 10017 §6.1.3.3.2）：跨站表單和 <img> 帶不了，
// 跨站 fetch 帶了會觸發預檢，而我們不回 CORS 標頭，瀏覽器就擋下。
export const CSRF_HEADER = "x-nlc-auth";
const SESSION_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const MEMBER_REFRESH_BUDGET_MS = 5000;
const LOGTO_FAILURE_CODES = new Set([
  "access_denied", "login_required", "consent_required", "interaction_required", "invalid_request",
  "invalid_grant", "server_error", "temporarily_unavailable"
]);
const FAILURE_DETAILS = new Set([
  "profile_resolution_failed", "invalid_logto_token", "missing_access_token", "timeout", "network"
]);

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };

function json(body, status = 200, extraHeaders = {}) {
  const headers = new Headers({ "Content-Type": "application/json; charset=utf-8", ...NO_STORE });
  for (const [key, value] of Object.entries(extraHeaders)) {
    for (const item of [].concat(value)) headers.append(key, item);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function redirect(location, cookies = []) {
  const headers = new Headers({ Location: location, ...NO_STORE });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}

/** 只接受本站的路徑：開頭一個 /、不是 //、不含反斜線或控制字元、不進 /api/。 */
export function safeReturnTo(raw) {
  const value = String(raw || "");
  if (!value.startsWith("/") || value.startsWith("//") || value.length > 512) return "/";
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return "/";
  try {
    const url = new URL(value, "https://example.invalid");
    if (url.origin !== "https://example.invalid" || url.pathname.startsWith("/api/")) return "/";
    return `${url.pathname}${url.search}${url.hash}`;
  } catch (_) {
    return "/";
  }
}

/** JSON 端點的 CSRF 檢查：要有自訂標頭；有 Origin 時必須是本站。 */
export function passesCsrfCheck(request) {
  if (request.headers.get(CSRF_HEADER) !== "1") return false;
  const origin = request.headers.get("origin");
  if (!origin) return true;
  return origin === new URL(request.url).origin;
}

function readSessionToken(request) {
  const token = parseCookies(request.headers.get("cookie"))[SESSION_COOKIE] || "";
  return SESSION_TOKEN_RE.test(token) ? token : "";
}

function loginAppMode(value) {
  return value === "standalone" || value === "browser" ? value : null;
}

function loginDevice(userAgent) {
  if (/iPhone|iPad|iPod|Macintosh.*Mobile\//i.test(userAgent)) return "ios";
  if (/Android/i.test(userAgent)) return "android";
  if (/Windows NT|Macintosh|X11|Linux/i.test(userAgent)) return "desktop";
  return "other";
}

function loginFailureDetail(error) {
  if (!error) return null;
  if (FAILURE_DETAILS.has(error)) return error;
  return /^http_5\d{2}$/.test(error) ? "http_5xx" : "other";
}

async function errorRedirect(request, store, code, { cookies = [], app = null, error, verifiedSub } = {}) {
  const userAgent = request.headers.get("user-agent") || "";
  const device = loginDevice(userAgent);
  const inApp = /\bLine\/|FBAN|FBAV|Instagram/i.test(userAgent);
  const detail = loginFailureDetail(error);
  console.warn(JSON.stringify({ event: "auth_failure", code, detail, device, in_app: inApp, app }));
  try {
    await store.recordFailure?.({
      code, detail, subHash: verifiedSub ? sha256Hex(verifiedSub) : null, device, inApp, app
    });
  } catch (_) {
    // 紀錄失敗仍要把會友送回登入卡。
  }
  return redirect(`/?auth_error=${encodeURIComponent(code)}`, cookies);
}

function resolveDeps(deps = {}) {
  const config = deps.config || readAuthConfig(deps.env);
  if (!config.ok) return { config };
  const fetchImpl = deps.fetch || fetch;
  return {
    config,
    fetchImpl,
    now: deps.now || (() => Date.now()),
    store: deps.store || createSessionStore(config, fetchImpl),
    encKey: deps.encKey || parseEncKey(config.encKey),
    keySource: deps.keySource || null
  };
}

function notConfigured() {
  return json({ error: "auth_not_configured" }, 503);
}

// ── GET /api/auth/login ─────────────────────────────────────────────────────
// ?returnTo=/路徑   登入後回到哪裡
// ?prompt=login     要 Logto 顯示登入頁（換帳號）；其他值一律忽略
export async function handleLogin(request, deps = {}) {
  const ctx = resolveDeps(deps);
  if (!ctx.config.ok) return notConfigured();
  const url = new URL(request.url);
  const app = loginAppMode(url.searchParams.get("app"));
  let discovery;
  try {
    discovery = await getDiscovery(ctx.config.issuer, ctx.fetchImpl, ctx.now());
  } catch (_) {
    return errorRedirect(request, ctx.store, "sso_unavailable", { app });
  }
  const flow = {
    state: randomToken(24),
    verifier: randomToken(32),
    nonce: randomToken(24),
    returnTo: safeReturnTo(url.searchParams.get("returnTo")),
    createdAt: ctx.now(),
    app
  };
  const prompt = url.searchParams.get("prompt") === "login" ? "login consent" : "consent";
  const location = buildAuthorizeUrl(discovery, ctx.config, {
    redirectUri: `${url.origin}/api/auth/callback`,
    state: flow.state,
    challenge: pkceChallenge(flow.verifier),
    nonce: flow.nonce,
    prompt
  });
  return redirect(location, [serializeCookie(FLOW_COOKIE, encodeFlow(flow), { maxAge: FLOW_MAX_AGE_SEC, sameSite: "Lax" })]);
}

// ── GET /api/auth/callback ──────────────────────────────────────────────────
export async function handleCallback(request, deps = {}) {
  const ctx = resolveDeps(deps);
  if (!ctx.config.ok) return notConfigured();
  const url = new URL(request.url);
  const clearFlow = clearCookie(FLOW_COOKIE, "Lax");
  const flow = decodeFlow(parseCookies(request.headers.get("cookie"))[FLOW_COOKIE]);
  const app = loginAppMode(flow?.app);
  const fail = (code, diagnostics) => errorRedirect(request, ctx.store, code, { cookies: [clearFlow], app, ...diagnostics });

  const logtoError = url.searchParams.get("error");
  if (logtoError) {
    // 會友在 Logto 取消或 Logto 回錯：回首頁，前端照登入卡處理
    return fail(`logto_${LOGTO_FAILURE_CODES.has(logtoError) ? logtoError : "other"}`);
  }
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!flow || !code || !state || state !== flow.state) return fail("flow_mismatch");
  if (!Number.isFinite(flow.createdAt) || ctx.now() - flow.createdAt > FLOW_MAX_AGE_SEC * 1000) {
    return fail("flow_expired");
  }

  let discovery;
  try {
    discovery = await getDiscovery(ctx.config.issuer, ctx.fetchImpl, ctx.now());
  } catch (_) {
    return fail("sso_unavailable");
  }

  const exchanged = await exchangeCode(discovery, ctx.config, {
    code,
    verifier: flow.verifier,
    redirectUri: `${url.origin}/api/auth/callback`
  }, ctx.fetchImpl);
  if (!exchanged.ok) return fail(exchanged.rejected ? "code_rejected" : "sso_unavailable", { error: exchanged.error });
  const { access_token: accessToken, id_token: idToken, refresh_token: refreshToken } = exchanged.tokens;

  let idClaims;
  try {
    idClaims = await verifyIdToken(idToken, discovery, ctx.config, flow.nonce, ctx.keySource);
  } catch (_) {
    return fail("id_token_invalid");
  }

  const member = await callNlcSession(ctx.config, { accessToken, idToken }, ctx.fetchImpl);
  if (!member.ok) {
    const memberError = member.status === 409 ? "account_unresolved"
      : member.rejected ? "member_token_rejected" : "member_sync_unavailable";
    return fail(memberError, { error: member.error, verifiedSub: idClaims.sub });
  }

  const snapshot = pickMemberSnapshot(member.payload);
  const sessionToken = randomToken(32);
  try {
    await ctx.store.create({
      tokenHash: sha256Hex(sessionToken),
      profileId: snapshot.profile.id,
      logtoSub: String(idClaims.sub),
      refreshTokenEnc: encryptSecret(refreshToken, ctx.encKey),
      memberSnapshot: snapshot,
      userAgent: request.headers.get("user-agent") || ""
    });
  } catch (err) {
    const inactive = String(err?.detail || "").includes("app_session_profile_inactive");
    return fail(inactive ? "account_inactive" : "session_store_unavailable", { verifiedSub: idClaims.sub });
  }

  return redirect(flow.returnTo || "/", [
    clearFlow,
    serializeCookie(SESSION_COOKIE, sessionToken, { maxAge: 365 * 24 * 60 * 60 })
  ]);
}

// 會員資料超過 24 小時：用保管的 Logto refresh token 換新 token，再問一次 nlc-session。
// 任何失敗都沿用上次的資料；Logto 明確拒絕才把保管的 token 丟掉，之後不再試（等下次登入）。
async function recheckMember(ctx, session) {
  const refreshToken = decryptSecret(session.logto_refresh_token_enc, ctx.encKey);
  if (!refreshToken) return null;
  let discovery;
  try {
    discovery = await getDiscovery(ctx.config.issuer, ctx.fetchImpl, ctx.now());
  } catch (_) {
    return null;
  }
  const refreshed = await refreshTokens(discovery, ctx.config, refreshToken, ctx.fetchImpl);
  if (!refreshed.ok) {
    if (refreshed.rejected) await ctx.store.dropLogtoToken(session.id).catch(() => {});
    return null;
  }
  const rotated = refreshed.tokens.refresh_token && refreshed.tokens.refresh_token !== refreshToken
    ? encryptSecret(refreshed.tokens.refresh_token, ctx.encKey)
    : null;
  const member = await callNlcSession(ctx.config, {
    accessToken: refreshed.tokens.access_token,
    idToken: refreshed.tokens.id_token
  }, ctx.fetchImpl);
  const snapshot = member.ok ? pickMemberSnapshot(member.payload) : null;
  // Logto 輪替了 token 就一定要存，否則下次用舊的會被拒
  if (snapshot || rotated) await ctx.store.updateMember(session.id, snapshot, rotated).catch(() => {});
  return snapshot;
}

function withBudget(promise, ms) {
  let timer;
  return Promise.race([
    promise.catch(() => null),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); })
  ]).finally(() => clearTimeout(timer));
}

function sessionBody(session, snapshot) {
  const { state, block } = decideSessionState(snapshot);
  return {
    state,
    block: block ? { reason: block.reason, requiredActionUrl: block.requiredActionUrl || null } : null,
    profile_id: session.profile_id,
    member_checked_at: session.member_checked_at || null,
    idle_expires_at: session.idle_expires_at,
    absolute_expires_at: session.absolute_expires_at
  };
}

// ── GET /api/auth/session ───────────────────────────────────────────────────
export async function handleSession(request, deps = {}) {
  if (!passesCsrfCheck(request)) return json({ error: "forbidden" }, 403);
  const ctx = resolveDeps(deps);
  if (!ctx.config.ok) return notConfigured();
  const token = readSessionToken(request);
  if (!token) return json({ state: "signed_out" });

  let session;
  try {
    session = await ctx.store.touch(sha256Hex(token));
  } catch (_) {
    // 資料庫暫時連不上：不能當成登出，否則網路一抖會友就被踢出去
    return json({ error: "session_store_unavailable" }, 503);
  }
  if (!session) return json({ state: "signed_out" }, 200, { "Set-Cookie": clearCookie(SESSION_COOKIE) });

  let snapshot = session.member_snapshot;
  if (memberSnapshotIsStale(session.member_checked_at, ctx.now())) {
    const fresh = await withBudget(recheckMember(ctx, session), MEMBER_REFRESH_BUDGET_MS);
    if (fresh) {
      snapshot = fresh;
      session = { ...session, member_checked_at: new Date(ctx.now()).toISOString() };
    }
  }
  return json(sessionBody(session, snapshot));
}

// ── POST /api/auth/token ────────────────────────────────────────────────────
// #737：session 有效就簽一張 10 分鐘的短效票，前端拿它（只放記憶體）直接打 Edge Function。
// 不重查會員資料（那是 /api/auth/session 的事），也不看會員狀態卡：權限由 Edge Function 照舊判斷。
export async function handleToken(request, deps = {}) {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { Allow: "POST" });
  if (!passesCsrfCheck(request)) return json({ error: "forbidden" }, 403);
  const ctx = resolveDeps(deps);
  if (!ctx.config.ok) return notConfigured();

  const token = readSessionToken(request);
  if (!token) return json({ state: "signed_out" }, 401);
  let session;
  try {
    session = await ctx.store.touch(sha256Hex(token));
  } catch (_) {
    return json({ error: "session_store_unavailable" }, 503);
  }
  if (!session) return json({ state: "signed_out" }, 401, { "Set-Cookie": clearCookie(SESSION_COOKIE) });

  // 先確認登入狀態再載金鑰：金鑰設錯時，沒登入的人照樣拿到 signed_out，不是 503
  let signer;
  try {
    signer = deps.ticketSigner || await loadTicketSigner(ctx.config.ticketSigningKey, ctx.config.ticketAudience);
  } catch (_) {
    return json({ error: "ticket_not_configured" }, 503);
  }
  let signed;
  try {
    signed = await signer.sign({ profileId: session.profile_id, sessionId: session.id, now: ctx.now() });
  } catch (_) {
    return json({ error: "ticket_sign_failed" }, 500);
  }
  const { ticket, expiresIn, expiresAt } = signed;
  return json({ ticket, token_type: "Bearer", expires_in: expiresIn, expires_at: expiresAt, profile_id: session.profile_id });
}

// ── POST /api/auth/logout ───────────────────────────────────────────────────
export async function handleLogout(request, deps = {}) {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { Allow: "POST" });
  if (!passesCsrfCheck(request)) return json({ error: "forbidden" }, 403);
  const ctx = resolveDeps(deps);
  if (!ctx.config.ok) return notConfigured();
  const token = readSessionToken(request);
  if (token) {
    try {
      const sealed = await ctx.store.revoke(sha256Hex(token), "logout");
      const refreshToken = decryptSecret(sealed, ctx.encKey);
      if (refreshToken) {
        const discovery = await getDiscovery(ctx.config.issuer, ctx.fetchImpl, ctx.now()).catch(() => null);
        if (discovery) await revokeRefreshToken(discovery, ctx.config, refreshToken, ctx.fetchImpl);
      }
    } catch (_) {
      return json({ error: "session_store_unavailable" }, 503);
    }
  }
  return json({ ok: true }, 200, { "Set-Cookie": clearCookie(SESSION_COOKIE) });
}
