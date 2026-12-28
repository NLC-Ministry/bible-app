// #736 /api/auth/* 的處理邏輯。api/auth/*.mjs 只是把 Vercel 的請求轉進來；
// 相依（設定、fetch、資料表、時間）都可注入，測試不用打真的 Logto／Supabase。
import { randomUUID } from "node:crypto";
import { readAuthConfig } from "./config.mjs";
import {
  FLOW_COOKIE,
  FLOW_MAX_AGE_SEC,
  LOGIN_RETURNED_COOKIE,
  LOGIN_RETURNED_MAX_AGE_SEC,
  SESSION_COOKIE,
  clearCookie,
  decodeFlow,
  encodeFlow,
  parseCookies,
  serializeCookie
} from "./cookies.mjs";
import { decryptSecret, encryptSecret, parseEncKey, pkceChallenge, randomToken, sha256Hex } from "./crypto.mjs";
import {
  APPROVE_COOKIE_MAX_AGE_SEC,
  CHALLENGE_TTL_SEC,
  CLAIM_GRACE_SEC,
  HANDOFF_APPROVE_COOKIE,
  HANDOFF_COOKIE,
  handoffCode,
  handoffCookieValue,
  handoffSessionToken,
  issueHandoff,
  readHandoffCookie,
  verifyChallenge
} from "./handoff.mjs";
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
import { currentLoginMethod } from "../../js/modules/account-switch-hint.mjs";
import { createSessionStore } from "./store.mjs";
import { loadTicketSigner } from "./ticket.mjs";

// 前端呼叫 JSON 端點時一定要帶的自訂標頭（RFC 10017 §6.1.3.3.2）：跨站表單和 <img> 帶不了，
// 跨站 fetch 帶了會觸發預檢，而我們不回 CORS 標頭，瀏覽器就擋下。
export const CSRF_HEADER = "x-nlc-auth";
const SESSION_MAX_AGE_SEC = 365 * 24 * 60 * 60;
// #787：瀏覽器裡「登入主畫面 App」的確認頁（login-handoff.html）。
const HANDOFF_PAGE = "/login-handoff";
const SESSION_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MEMBER_REFRESH_BUDGET_MS = 5000;
const LOGTO_FAILURE_CODES = new Set([
  "access_denied", "login_required", "consent_required", "interaction_required", "invalid_request",
  "invalid_grant", "server_error", "temporarily_unavailable"
]);
const FAILURE_DETAILS = new Set([
  "profile_resolution_failed", "invalid_logto_token", "missing_access_token", "timeout", "network"
]);

// 登入是怎麼觸發的（前端 buildLoginUrl 的 trigger），只用在登入診斷（#798）。
const LOGIN_TRIGGERS = new Set([
  "button", "bridge", "auto", "silent_upgrade", "standalone_auto", "standalone_button", "recheck"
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
    const path = `${url.pathname}${url.search}${url.hash}`;
    // 整理過的路徑再驗一次開頭
    return path.startsWith("//") ? "/" : path;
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

function loginClient(request) {
  const userAgent = request.headers.get("user-agent") || "";
  return { device: loginDevice(userAgent), inApp: /\bLine\/|FBAN|FBAV|Instagram/i.test(userAgent) };
}

// #798 登入診斷：寫不進去、逾時、函式還沒部署，都不影響登入。
async function startAttempt(ctx, request, url, { app, handoff }) {
  const id = randomUUID();
  const sessionToken = readSessionToken(request);
  const trigger = url.searchParams.get("from");
  try {
    await ctx.store.startAttempt?.({
      id,
      trigger: handoff ? "handoff" : LOGIN_TRIGGERS.has(trigger) ? trigger : "unknown",
      app,
      ...loginClient(request),
      cookiePresent: SESSION_COOKIE in parseCookies(request.headers.get("cookie")),
      tokenHash: sessionToken ? sha256Hex(sessionToken) : null,
      knownDevice: url.searchParams.get("known") === "1",
      forcedPrompt: Boolean(handoff) || url.searchParams.get("prompt") === "login"
    });
  } catch (_) {
    // 照常登入
  }
  return id;
}

async function finishAttempt(store, id, result) {
  if (!id) return;
  try {
    await store.finishAttempt?.(id, result);
  } catch (_) {
    // 照常登入
  }
}

async function errorRedirect(request, store, code, { cookies = [], app = null, error, verifiedSub, handoff = null, attempt = null } = {}) {
  const { device, inApp } = loginClient(request);
  const detail = loginFailureDetail(error);
  console.warn(JSON.stringify({ event: "auth_failure", code, detail, device, in_app: inApp, app }));
  const recordFailure = async () => store.recordFailure?.({
    code, detail, subHash: verifiedSub ? sha256Hex(verifiedSub) : null, device, inApp, app
  });
  // 紀錄失敗仍要把會友送回登入卡。
  await Promise.all([recordFailure().catch(() => {}), finishAttempt(store, attempt, code)]);
  // #787：替主畫面 App 登入時留在確認頁說明，帶著同一個挑戰值可以直接再試。
  if (handoff) return redirect(`${HANDOFF_PAGE}?error=${encodeURIComponent(code)}&h=${encodeURIComponent(handoff)}`, cookies);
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
// ?from=、?known=1  登入診斷（#798）：怎麼觸發的、這台裝置登入過；不影響登入
// ?handoff=挑戰值   #787：替主畫面 App 登入，完成後到確認頁。一律顯示登入頁，由會友自己按 LINE：
//                   LINE 文件說 iOS 上用程式轉址可能叫不出 LINE App，所以不用 direct_sign_in 跳過這頁。
export async function handleLogin(request, deps = {}) {
  const ctx = resolveDeps(deps);
  if (!ctx.config.ok) return notConfigured();
  const url = new URL(request.url);
  const app = loginAppMode(url.searchParams.get("app"));
  const handoff = url.searchParams.has("handoff") ? url.searchParams.get("handoff") : null;
  if (handoff !== null && !verifyChallenge(handoff, ctx.encKey, ctx.now())) {
    return redirect(`${HANDOFF_PAGE}?error=handoff_expired`);
  }
  const [discovery, attempt] = await Promise.all([
    getDiscovery(ctx.config.issuer, ctx.fetchImpl, ctx.now()).catch(() => null),
    startAttempt(ctx, request, url, { app, handoff })
  ]);
  if (!discovery) return errorRedirect(request, ctx.store, "sso_unavailable", { app, handoff, attempt });
  const flow = {
    state: randomToken(24),
    verifier: randomToken(32),
    nonce: randomToken(24),
    returnTo: safeReturnTo(url.searchParams.get("returnTo")),
    createdAt: ctx.now(),
    app,
    attempt,
    ...(handoff ? { handoff } : {})
  };
  const prompt = handoff || url.searchParams.get("prompt") === "login" ? "login consent" : "consent";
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
  const flow = decodeFlow(parseCookies(request.headers.get("cookie"))[FLOW_COOKIE]);
  const state = url.searchParams.get("state");
  // state 對得上才算這個流程的回呼。同一個瀏覽器先後開始兩次登入、先開始的那次晚回來時，cookie 是另一次的：
  // 不清掉、不用它的交接資料、也不記到它的結果（#798）。沒用到的 cookie 15 分鐘後自己失效。
  const ownFlow = Boolean(flow && state === flow.state);
  const clearFlow = flow && !ownFlow ? [] : [clearCookie(FLOW_COOKIE, "Lax")];
  const attempt = ownFlow && UUID_RE.test(String(flow.attempt || "")) ? flow.attempt : null;
  const app = loginAppMode(flow?.app);
  // flow cookie 沒有簽章，挑戰值要重驗（在登入頁停太久也會過期）。
  const challenge = ownFlow && flow.handoff ? verifyChallenge(flow.handoff, ctx.encKey, ctx.now()) : null;
  const handoff = challenge ? flow.handoff : null;
  const fail = (code, diagnostics) => errorRedirect(request, ctx.store, code, { cookies: clearFlow, app, handoff, attempt, ...diagnostics });
  if (ownFlow && flow.handoff && !challenge) {
    await finishAttempt(ctx.store, attempt, "handoff_expired");
    return redirect(`${HANDOFF_PAGE}?error=handoff_expired`, clearFlow);
  }

  const logtoError = url.searchParams.get("error");
  if (logtoError) {
    // 會友在 Logto 取消或 Logto 回錯：回首頁，前端照登入卡處理
    return fail(`logto_${LOGTO_FAILURE_CODES.has(logtoError) ? logtoError : "other"}`);
  }
  const code = url.searchParams.get("code");
  if (!ownFlow || !code) return fail("flow_mismatch");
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
  if (challenge) {
    // 還不建 session：先暫存，會友在確認頁按「是」之後由主畫面 App 領取。
    const approveToken = randomToken(32);
    try {
      const stored = await ctx.store.storeHandoff({
        challengeHash: challenge.hash,
        approveTokenHash: sha256Hex(approveToken),
        profileId: snapshot.profile.id,
        logtoSub: String(idClaims.sub),
        refreshTokenEnc: encryptSecret(refreshToken, ctx.encKey),
        memberSnapshot: snapshot
      });
      // 這個挑戰已經核准過：不能再換人，請會友回 App 重新開始。
      if (!stored) {
        await finishAttempt(ctx.store, attempt, "handoff_used");
        return redirect(`${HANDOFF_PAGE}?error=handoff_used`, clearFlow);
      }
    } catch (err) {
      const inactive = String(err?.detail || "").includes("app_session_profile_inactive");
      return fail(inactive ? "account_inactive" : "session_store_unavailable", { verifiedSub: idClaims.sub });
    }
    await finishAttempt(ctx.store, attempt, "handoff_parked");
    return redirect(`${HANDOFF_PAGE}?h=${encodeURIComponent(handoff)}`, [
      ...clearFlow,
      serializeCookie(HANDOFF_APPROVE_COOKIE, approveToken, { maxAge: APPROVE_COOKIE_MAX_AGE_SEC })
    ]);
  }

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

  await finishAttempt(ctx.store, attempt, "success");
  // flow cookie 沒有簽章，回去的路徑要重驗
  return redirect(safeReturnTo(flow.returnTo), [
    ...clearFlow,
    // 在同一個 App 裡用一般方式登入了：先前按過的「用 LINE 登入」作廢，不會晚點又換帳號。
    clearCookie(HANDOFF_COOKIE),
    serializeCookie(SESSION_COOKIE, sessionToken, { maxAge: SESSION_MAX_AGE_SEC }),
    serializeCookie(LOGIN_RETURNED_COOKIE, "1", { maxAge: LOGIN_RETURNED_MAX_AGE_SEC, sameSite: "Lax", httpOnly: false })
  ]);
}

// ── /api/auth/handoff（#787）────────────────────────────────────────────────
// GET                      確認頁：這次登入的是誰、核對數字、進行到哪
// POST {action:"start"}    主畫面 App：拿密鑰 cookie 和挑戰值（不寫資料庫）
// POST {action:"approve"}  確認頁按「是」；login_id 是畫面上那一次登入
// POST {action:"claim"}    主畫面 App 領取登入
export async function handleHandoff(request, deps = {}) {
  if (request.method !== "GET" && request.method !== "POST") {
    return json({ error: "method_not_allowed" }, 405, { Allow: "GET, POST" });
  }
  if (!passesCsrfCheck(request)) return json({ error: "forbidden" }, 403);
  const ctx = resolveDeps(deps);
  if (!ctx.config.ok) return notConfigured();
  const cookies = parseCookies(request.headers.get("cookie"));
  if (request.method === "GET") return handoffStatus(ctx, cookies, new URL(request.url).searchParams.get("h"));
  const body = await request.json().catch(() => null);
  if (body?.action === "start") return handoffStart(ctx, cookies);
  if (body?.action === "approve") return handoffApprove(ctx, cookies, body.login_id);
  if (body?.action === "claim") return handoffClaim(ctx, cookies, request);
  return json({ error: "invalid_action" }, 400);
}

function handoffStart(ctx, cookies) {
  const issued = issueHandoff(cookies[HANDOFF_COOKIE], ctx.encKey, ctx.now());
  // 給剩餘秒數、不給時刻：手機時間不準的人才不會一直被當成過期
  const expiresIn = issued.exp - Math.floor(ctx.now() / 1000);
  return json({ challenge: issued.challenge, code: issued.code, expires_in: expiresIn }, 200, {
    "Set-Cookie": serializeCookie(HANDOFF_COOKIE, handoffCookieValue(issued), { maxAge: CHALLENGE_TTL_SEC + CLAIM_GRACE_SEC })
  });
}

function readApproveTokenHash(cookies) {
  const token = cookies[HANDOFF_APPROVE_COOKIE] || "";
  return SESSION_TOKEN_RE.test(token) ? sha256Hex(token) : "";
}

async function handoffStatus(ctx, cookies, challenge) {
  const approveTokenHash = readApproveTokenHash(cookies);
  if (!approveTokenHash) return json({ state: "none" });
  let row;
  try {
    row = await ctx.store.getHandoff(approveTokenHash);
  } catch (_) {
    return json({ error: "session_store_unavailable" }, 503);
  }
  // 確認 cookie 只有最近一次登入的；重新整理舊分頁時，不能拿來顯示另一次交接的帳號
  if (!row || String(challenge || "").split(".")[0] !== row.challenge_hash) return json({ state: "none" });
  const profile = row.member_snapshot?.profile || {};
  return json({
    state: row.state,
    login_id: row.login_id,
    code: handoffCode(row.challenge_hash),
    name: String(profile.name || ""),
    account: currentLoginMethod(profile).masked
  });
}

async function handoffApprove(ctx, cookies, loginId) {
  const approveTokenHash = readApproveTokenHash(cookies);
  if (!approveTokenHash || !UUID_RE.test(String(loginId || ""))) return json({ state: "none" });
  try {
    return json({ state: await ctx.store.approveHandoff(approveTokenHash, loginId) });
  } catch (_) {
    return json({ error: "session_store_unavailable" }, 503);
  }
}

async function handoffClaim(ctx, cookies, request) {
  const cleared = clearCookie(HANDOFF_COOKIE);
  const handoff = readHandoffCookie(cookies[HANDOFF_COOKIE], ctx.encKey, ctx.now());
  let sessionToken;
  let state;
  try {
    // 已經登入了（例如剛用手機登入）：不覆蓋。放在密鑰檢查前面：上次領取的 cookie 已經換好、
    // 只是回應內容沒讀到時，密鑰已經清掉，不能說成過期。
    const current = readSessionToken(request);
    if (current && await ctx.store.touch(sha256Hex(current))) {
      return json({ state: "already_signed_in" }, 200, { "Set-Cookie": cleared });
    }
    if (!handoff) return json({ state: "expired" }, 200, { "Set-Cookie": cleared });
    sessionToken = handoffSessionToken(handoff.secret, ctx.encKey);
    state = await ctx.store.claimHandoff(handoff.hash, sha256Hex(sessionToken), request.headers.get("user-agent") || "");
  } catch (err) {
    if (String(err?.detail || "").includes("app_session_profile_inactive")) {
      return json({ state: "inactive" }, 200, { "Set-Cookie": cleared });
    }
    return json({ error: "session_store_unavailable" }, 503);
  }
  if (state === "signed_in") {
    return json({ state }, 200, {
      "Set-Cookie": [cleared, serializeCookie(SESSION_COOKIE, sessionToken, { maxAge: SESSION_MAX_AGE_SEC })]
    });
  }
  if (state === "waiting") return json({ state });
  return json({ state: "expired" }, 200, { "Set-Cookie": cleared });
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
  // #787：從 LINE 交接領取的登入，回應沒送到時瀏覽器只有密鑰、沒有 session cookie，也要一起撤銷。
  // 不看期限：在到期前一刻領到的登入，到期後登出仍要撤銷。
  const handoff = readHandoffCookie(parseCookies(request.headers.get("cookie"))[HANDOFF_COOKIE], ctx.encKey, ctx.now(), Infinity);
  const tokens = new Set([readSessionToken(request), handoff ? handoffSessionToken(handoff.secret, ctx.encKey) : ""].filter(Boolean));
  if (handoff) {
    // 要在撤銷之前：先擋住還在途中的領取，再撤銷已經領到的
    try {
      await ctx.store.cancelHandoff(handoff.hash);
    } catch (_) {
      return json({ error: "session_store_unavailable" }, 503);
    }
  }
  for (const token of tokens) {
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
  return json({ ok: true }, 200, { "Set-Cookie": [clearCookie(SESSION_COOKIE), clearCookie(HANDOFF_COOKIE)] });
}
