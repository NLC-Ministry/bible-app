// #736 Vercel /api/auth：登入、回呼、狀態、登出。Logto／Supabase 全部用假的 fetch。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { readAuthConfig } from "../server/auth/config.mjs";
import { FLOW_COOKIE, LOGIN_RETURNED_COOKIE, SESSION_COOKIE, decodeFlow, encodeFlow, parseCookies } from "../server/auth/cookies.mjs";
import { decryptSecret, encryptSecret, parseEncKey, sha256Hex } from "../server/auth/crypto.mjs";
import { decideSessionState, memberSnapshotIsStale } from "../server/auth/member.mjs";
import { _resetOidcCaches } from "../server/auth/oidc.mjs";
import { createSessionStore, serviceRoleHeaders } from "../server/auth/store.mjs";
import {
  handleCallback,
  handleLogin,
  handleLogout,
  handleSession,
  passesCsrfCheck,
  safeReturnTo
} from "../server/auth/handlers.mjs";

const ORIGIN = "https://bible.example.test";
const ISSUER = "https://sso.example.test/oidc";
const ENC_KEY = Buffer.alloc(32, 7).toString("base64url");
const env = {
  NLC_AUTH_CLIENT_ID: "web-client",
  NLC_AUTH_CLIENT_SECRET: "web-secret",
  NLC_LOGTO_ISSUER: ISSUER,
  NLC_PLATFORM_RESOURCE: "https://platform.example.test",
  SUPABASE_URL: "https://db.example.test",
  SUPABASE_ANON_KEY: "anon",
  SUPABASE_SERVICE_ROLE_KEY: "service",
  AUTH_TOKEN_ENC_KEY: ENC_KEY
};
const config = readAuthConfig(env);
const encKey = parseEncKey(ENC_KEY);
const discovery = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/auth`,
  token_endpoint: `${ISSUER}/token`,
  revocation_endpoint: `${ISSUER}/token/revocation`,
  jwks_uri: `${ISSUER}/jwks`
};
const confirmedProfile = { id: "profile-1", member_context_contract_version: 2, member_context_membership_lifecycle_state: "active" };

let keys;
async function idToken(claims) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(ISSUER)
    .setAudience("web-client")
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(keys.privateKey);
}

function fakeFetch(routes) {
  const calls = [];
  const impl = vi.fn(async (url, init = {}) => {
    calls.push({ url: String(url), init });
    for (const [match, respond] of routes) {
      if (String(url).startsWith(match)) {
        const { status = 200, body = {} } = await respond(init, url);
        return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
      }
    }
    throw new TypeError(`unexpected fetch ${url}`);
  });
  impl.calls = calls;
  return impl;
}

function fakeStore(overrides = {}) {
  return {
    recordFailure: vi.fn(async () => {}),
    create: vi.fn(async () => ({ id: "s1" })),
    touch: vi.fn(async () => null),
    updateMember: vi.fn(async () => {}),
    dropLogtoToken: vi.fn(async () => {}),
    revoke: vi.fn(async () => null),
    ...overrides
  };
}

function get(path, headers = {}) {
  return new Request(`${ORIGIN}${path}`, { headers });
}

const discoveryRoute = [`${ISSUER}/.well-known/openid-configuration`, () => ({ body: discovery })];

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  _resetOidcCaches();
  if (!keys) {
    keys = await generateKeyPair("RS256");
    keys.jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" }] });
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("小工具", () => {
  it("returnTo 只收本站路徑", () => {
    expect(safeReturnTo("/grade.html?paper=1#x")).toBe("/grade.html?paper=1#x");
    expect(safeReturnTo("//evil.example")).toBe("/");
    expect(safeReturnTo("https://evil.example/")).toBe("/");
    expect(safeReturnTo("/\\evil.example")).toBe("/");
    expect(safeReturnTo("/api/auth/logout")).toBe("/");
    expect(safeReturnTo("")).toBe("/");
    for (const raw of ["/.//x.example", "/a/..//x.example/p", "/%2e//x.example"]) expect(safeReturnTo(raw)).toBe("/");
  });

  it("CSRF：要自訂標頭，Origin 必須是本站", () => {
    expect(passesCsrfCheck(get("/api/auth/session"))).toBe(false);
    expect(passesCsrfCheck(get("/api/auth/session", { "x-nlc-auth": "1" }))).toBe(true);
    expect(passesCsrfCheck(get("/api/auth/session", { "x-nlc-auth": "1", origin: ORIGIN }))).toBe(true);
    expect(passesCsrfCheck(get("/api/auth/session", { "x-nlc-auth": "1", origin: "https://evil.example" }))).toBe(false);
  });

  it("加密保管的 token：解得回來，被改過或換了金鑰就當成沒有", () => {
    const sealed = encryptSecret("refresh-1", encKey);
    expect(decryptSecret(sealed, encKey)).toBe("refresh-1");
    expect(decryptSecret(sealed.slice(0, -2) + "AA", encKey)).toBeNull();
    expect(decryptSecret(sealed, Buffer.alloc(32, 1))).toBeNull();
    expect(encryptSecret("", encKey)).toBeNull();
    expect(() => parseEncKey("short")).toThrow();
  });

  it("新版 Secret key 只放 apikey；舊版 service_role JWT 兩個標頭都放", async () => {
    expect(serviceRoleHeaders("sb_secret_abc")).toEqual({ apikey: "sb_secret_abc", "Content-Type": "application/json", Accept: "application/json" });
    expect(serviceRoleHeaders("eyJhbGciOi.x.y").Authorization).toBe("Bearer eyJhbGciOi.x.y");

    const fetchImpl = fakeFetch([[`${env.SUPABASE_URL}/rest/v1/rpc/app_session_touch`, () => ({ body: [] })]]);
    await createSessionStore({ ...config, serviceRoleKey: "sb_secret_abc" }, fetchImpl).touch("h");
    expect(fetchImpl.calls[0].init.headers).not.toHaveProperty("Authorization");
  });

  it("缺設定就不啟用", () => {
    expect(readAuthConfig({ ...env, NLC_AUTH_CLIENT_SECRET: "" })).toEqual({ ok: false, missing: ["NLC_AUTH_CLIENT_SECRET"] });
  });

  it("狀態判斷沿用 getUserOnboardingBlock；會員中心暫時讀不到不擋", () => {
    expect(decideSessionState({ profile: confirmedProfile }).state).toBe("signed_in");
    expect(decideSessionState({ profile: { id: "p", member_context_sync_error: "member_hub_context_not_found" } }).state).toBe("needs_registration");
    expect(decideSessionState({ profile: { ...confirmedProfile, member_context_membership_lifecycle_state: "inactive" } }).state).toBe("inactive");
    const unavailable = decideSessionState({ profile: { id: "p" } });
    expect(unavailable).toMatchObject({ state: "signed_in", block: { reason: "member_context_unavailable" } });
  });

  it("會員資料滿 24 小時才重查", () => {
    const now = Date.parse("2026-12-02T12:00:00Z");
    expect(memberSnapshotIsStale("2026-12-02T00:00:00Z", now)).toBe(false);
    expect(memberSnapshotIsStale("2026-12-01T11:59:59Z", now)).toBe(true);
    expect(memberSnapshotIsStale(null, now)).toBe(true);
  });
});

describe("GET /api/auth/login", () => {
  it("轉去 Logto：PKCE、nonce、offline_access＋prompt=consent，流程存在 Lax 的 HttpOnly cookie", async () => {
    const fetchImpl = fakeFetch([discoveryRoute]);
    const response = await handleLogin(get("/api/auth/login?returnTo=/grade.html%3Fpaper%3D1&app=standalone"), { config, fetch: fetchImpl, store: fakeStore(), encKey });
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location"));
    expect(`${location.origin}${location.pathname}`).toBe(discovery.authorization_endpoint);
    const params = location.searchParams;
    expect(params.get("client_id")).toBe("web-client");
    expect(params.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback`);
    expect(params.get("scope")).toContain("offline_access");
    expect(params.get("prompt")).toBe("consent");
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(params.get("resource")).toBe("https://platform.example.test");

    const setCookie = response.headers.get("set-cookie");
    expect(setCookie).toMatch(new RegExp(`^${FLOW_COOKIE}=`));
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
    const flow = decodeFlow(parseCookies(setCookie.split(";")[0])[FLOW_COOKIE]);
    expect(flow.state).toBe(params.get("state"));
    expect(flow.nonce).toBe(params.get("nonce"));
    expect(flow.returnTo).toBe("/grade.html?paper=1");
    expect(flow.app).toBe("standalone");
  });

  it("忽略不合法的 app 參數", async () => {
    const response = await handleLogin(get("/api/auth/login?app=invalid"), { config, fetch: fakeFetch([discoveryRoute]), store: fakeStore(), encKey });
    const cookie = response.headers.get("set-cookie").split(";")[0];
    expect(decodeFlow(parseCookies(cookie)[FLOW_COOKIE]).app).toBeNull();
  });

  it("?prompt=login 換帳號時要 Logto 顯示登入頁", async () => {
    const response = await handleLogin(get("/api/auth/login?prompt=login"), { config, fetch: fakeFetch([discoveryRoute]), store: fakeStore(), encKey });
    expect(new URL(response.headers.get("location")).searchParams.get("prompt")).toBe("login consent");
  });

  it("Logto 連不上：回首頁帶錯誤代碼", async () => {
    const fetchImpl = fakeFetch([[`${ISSUER}/.well-known`, () => ({ status: 502 })]]);
    const store = fakeStore();
    const response = await handleLogin(get("/api/auth/login?app=browser", { "user-agent": "Android Instagram" }), { config, fetch: fetchImpl, store, encKey });
    const event = { code: "sso_unavailable", detail: null, device: "android", app: "browser" };
    expect(response.headers.get("location")).toBe("/?auth_error=sso_unavailable");
    expect(store.recordFailure).toHaveBeenCalledWith({ ...event, inApp: true, subHash: null });
    expect(JSON.parse(console.warn.mock.calls[0][0])).toEqual({ event: "auth_failure", ...event, in_app: true });
  });
});

describe("GET /api/auth/callback", () => {
  const now = Date.parse("2026-12-02T08:00:00Z");
  const flow = { state: "s".repeat(32), verifier: "v".repeat(43), nonce: "n".repeat(32), returnTo: "/plans", createdAt: now - 60_000 };
  const callbackRequest = (query = `code=abc&state=${flow.state}`, flowValue = flow) =>
    get(`/api/auth/callback?${query}`, { cookie: `${FLOW_COOKIE}=${encodeFlow(flowValue)}`, "user-agent": "UA" });

  async function routes({ nonce = flow.nonce, nlcStatus = 200, nlcError = "invalid_logto_token", tokenStatus = 200 } = {}) {
    const id = await idToken({ sub: "logto-sub-1", nonce });
    return fakeFetch([
      discoveryRoute,
      [discovery.token_endpoint, () => (tokenStatus === 200
        ? { body: { access_token: "at-1", id_token: id, refresh_token: "rt-1", expires_in: 3600 } }
        : { status: tokenStatus })],
      [`${env.SUPABASE_URL}/functions/v1/nlc-session`, () => (nlcStatus === 200
        ? { body: { edge_session: true, profile: confirmedProfile, locked_fields: ["name"], membership_status: "active", org_projection_debug: { big: true } } }
        : { status: nlcStatus, body: { error: nlcError } })]
    ]);
  }

  it("換 token、驗 id_token、問 nlc-session、建 session，回到原本的頁面", async () => {
    const fetchImpl = await routes();
    const store = fakeStore();
    const response = await handleCallback(callbackRequest(), { config, fetch: fetchImpl, store, encKey, keySource: keys.jwks, now: () => now });

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/plans");
    expect(store.recordFailure).not.toHaveBeenCalled();

    const tokenCall = fetchImpl.calls.find((call) => call.url === discovery.token_endpoint);
    expect(tokenCall.init.headers.Authorization).toBe(`Basic ${Buffer.from("web-client:web-secret").toString("base64")}`);
    const tokenBody = new URLSearchParams(tokenCall.init.body);
    expect(tokenBody.get("code_verifier")).toBe(flow.verifier);
    expect(tokenBody.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback`);

    const nlcCall = fetchImpl.calls.find((call) => call.url.endsWith("/functions/v1/nlc-session"));
    expect(JSON.parse(nlcCall.init.body)).toMatchObject({ access_token: "at-1" });

    const created = store.create.mock.calls[0][0];
    expect(created.profileId).toBe("profile-1");
    expect(created.logtoSub).toBe("logto-sub-1");
    expect(decryptSecret(created.refreshTokenEnc, encKey)).toBe("rt-1");
    expect(created.memberSnapshot).toEqual({ profile: confirmedProfile, locked_fields: ["name"], membership_status: "active" });

    const cookies = response.headers.getSetCookie();
    const session = cookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    const token = session.split(";")[0].split("=")[1];
    expect(created.tokenHash).toBe(sha256Hex(token));
    expect(session).toContain("HttpOnly");
    expect(session).toContain("SameSite=Strict");
    expect(session).toContain("Max-Age=31536000");
    expect(cookies.some((c) => c.startsWith(`${FLOW_COOKIE}=;`) && c.includes("Max-Age=0"))).toBe(true);
  });

  it("state 對不上、流程過期、nonce 不符都不建 session", async () => {
    const store = fakeStore();
    const deps = async (opts) => ({ config, fetch: await routes(opts), store, encKey, keySource: keys.jwks, now: () => now });

    let response = await handleCallback(callbackRequest("code=abc&state=other"), await deps());
    expect(response.headers.get("location")).toBe("/?auth_error=flow_mismatch");

    response = await handleCallback(callbackRequest(undefined, { ...flow, createdAt: now - 20 * 60_000 }), await deps());
    expect(response.headers.get("location")).toBe("/?auth_error=flow_expired");

    response = await handleCallback(callbackRequest(), await deps({ nonce: "x".repeat(32) }));
    expect(response.headers.get("location")).toBe("/?auth_error=id_token_invalid");

    response = await handleCallback(get(`/api/auth/callback?code=abc&state=${flow.state}`), await deps());
    expect(response.headers.get("location")).toBe("/?auth_error=flow_mismatch");
    expect(store.create).not.toHaveBeenCalled();
    expect(store.recordFailure.mock.calls.map(([event]) => [event.code, event.subHash])).toEqual([
      ["flow_mismatch", null], ["flow_expired", null], ["id_token_invalid", null], ["flow_mismatch", null]
    ]);
  });

  it.each([
    ["access_denied", "logto_access_denied"],
    ["unlisted_provider_error", "logto_other"]
  ])("只記 Logto 白名單代碼（%s）", async (error, code) => {
    const store = fakeStore();
    const response = await handleCallback(callbackRequest(`error=${error}`, { ...flow, app: "standalone" }), { config, store, encKey, now: () => now });
    expect(response.headers.get("location")).toBe(`/?auth_error=${code}`);
    expect(store.recordFailure).toHaveBeenCalledWith({ code, detail: null, subHash: null, device: "other", inApp: false, app: "standalone" });
  });

  it.each([
    [400, "missing_access_token", "member_token_rejected", "missing_access_token"],
    [401, "invalid_logto_token", "member_token_rejected", "invalid_logto_token"],
    [403, "some_unknown_error", "member_token_rejected", "other"],
    [409, "profile_resolution_failed", "account_unresolved", "profile_resolution_failed"],
    [503, undefined, "member_sync_unavailable", "http_5xx"]
  ])("nlc-session 回應 %i 時記錄 %s，並保留已驗證 sub 的雜湊", async (status, error, code, detail) => {
    const store = fakeStore();
    const fetchImpl = await routes({ nlcStatus: status, nlcError: error ?? null });
    const response = await handleCallback(callbackRequest(), { config, fetch: fetchImpl, store, encKey, keySource: keys.jwks, now: () => now });
    expect(response.headers.get("location")).toBe(`/?auth_error=${code}`);
    expect(store.recordFailure).toHaveBeenCalledWith({ code, detail, subHash: sha256Hex("logto-sub-1"), device: "other", inApp: false, app: null });
    expect(console.warn).toHaveBeenCalledWith(JSON.stringify({ event: "auth_failure", code, detail, device: "other", in_app: false, app: null }));
    expect(store.create).not.toHaveBeenCalled();
  });

  it.each([
    [400, "code_rejected", "other"],
    [503, "sso_unavailable", "http_5xx"]
  ])("token 交換失敗 %i 時記錄 %s", async (tokenStatus, code, detail) => {
    const store = fakeStore();
    const response = await handleCallback(callbackRequest(), { config, fetch: await routes({ tokenStatus }), store, encKey, now: () => now });
    expect(response.headers.get("location")).toBe(`/?auth_error=${code}`);
    expect(store.recordFailure).toHaveBeenCalledWith(expect.objectContaining({ code, detail, subHash: null }));
  });

  it("callback 讀不到 Logto 設定時也記錄", async () => {
    const store = fakeStore();
    const response = await handleCallback(callbackRequest(), { config, fetch: fakeFetch([]), store, encKey, now: () => now });
    expect(response.headers.get("location")).toBe("/?auth_error=sso_unavailable");
    expect(store.recordFailure).toHaveBeenCalledWith(expect.objectContaining({ code: "sso_unavailable", subHash: null }));
  });

  it.each([
    ["app_session_profile_inactive", "account_inactive"],
    ["unavailable", "session_store_unavailable"]
  ])("session 無法建立（%s）時記錄 %s", async (detail, code) => {
    const store = fakeStore({ create: vi.fn(async () => { throw Object.assign(new Error("rpc"), { detail }); }) });
    const response = await handleCallback(callbackRequest(), { config, fetch: await routes(), store, encKey, keySource: keys.jwks, now: () => now });
    expect(response.headers.get("location")).toBe(`/?auth_error=${code}`);
    expect(store.recordFailure).toHaveBeenCalledWith(expect.objectContaining({ code, detail: null, subHash: sha256Hex("logto-sub-1") }));
    expect(response.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
  });

  it("RPC 掛住時中止 fetch，仍回 303 並清掉 flow cookie", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn((_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const responsePromise = handleCallback(get("/api/auth/callback?code=abc"), { config, fetch: fetchImpl, encKey });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(`${env.SUPABASE_URL}/rest/v1/rpc/app_login_failure_record`);
    expect(JSON.parse(init.body)).toEqual({ p_code: "flow_mismatch", p_detail: null, p_sub_hash: null, p_device: "other", p_in_app: false, p_app_mode: null });
    expect(console.warn).toHaveBeenCalledTimes(1);

    const overlapping = await handleCallback(get("/api/auth/callback?error=access_denied"), { config, fetch: fetchImpl, encKey });
    expect(overlapping.status).toBe(303);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(799);
    expect(init.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(init.signal.aborted).toBe(true);
    const response = await responsePromise;
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/?auth_error=flow_mismatch");
    expect(response.headers.get("set-cookie")).toContain(`${FLOW_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`);
  });
});

describe("登入診斷（#798）", () => {
  const ATTEMPT = "33333333-3333-4333-8333-333333333333";
  const now = Date.parse("2026-12-28T08:00:00Z");
  const flow = { state: "s".repeat(32), verifier: "v".repeat(43), nonce: "n".repeat(32), returnTo: "/", createdAt: now - 60_000, attempt: ATTEMPT };
  const attemptStore = (extra = {}) => fakeStore({ startAttempt: vi.fn(async () => {}), finishAttempt: vi.fn(async () => {}), ...extra });
  const login = (query, headers, store = attemptStore()) =>
    handleLogin(get(`/api/auth/login?${query}`, headers), { config, fetch: fakeFetch([discoveryRoute]), store, encKey }).then((response) => ({ response, store }));
  const callback = (query, store, flowValue = flow, opts = {}) =>
    handleCallback(get(`/api/auth/callback?${query}`, { cookie: `${FLOW_COOKIE}=${encodeFlow(flowValue)}` }),
      { config, store, encKey, keySource: keys.jwks, now: () => now, ...opts });
  async function okRoutes() {
    const id = await idToken({ sub: "logto-sub-1", nonce: flow.nonce });
    return fakeFetch([
      discoveryRoute,
      [discovery.token_endpoint, () => ({ body: { access_token: "at", id_token: id, refresh_token: "rt" } })],
      [`${env.SUPABASE_URL}/functions/v1/nlc-session`, () => ({ body: { edge_session: true, profile: confirmedProfile } })]
    ]);
  }

  it("開始登入時記下來源、裝置、有沒有帶登入 cookie；編號放進流程 cookie", async () => {
    const token = "t".repeat(43);
    const { response, store } = await login("from=bridge&known=1&app=browser", {
      "user-agent": "Mozilla/5.0 (Linux; Android 14) Chrome/126", cookie: `${SESSION_COOKIE}=${token}`
    });
    const [event] = store.startAttempt.mock.calls[0];
    expect(event).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/), trigger: "bridge", app: "browser", device: "android", inApp: false,
      cookiePresent: true, tokenHash: sha256Hex(token), knownDevice: true, forcedPrompt: false
    });
    expect(decodeFlow(parseCookies(response.headers.get("set-cookie").split(";")[0])[FLOW_COOKIE]).attempt).toBe(event.id);
  });

  it("沒帶 cookie、cookie 格式不對、來源不在白名單", async () => {
    expect((await login("")).store.startAttempt.mock.calls[0][0]).toMatchObject({ trigger: "unknown", cookiePresent: false, tokenHash: null, knownDevice: false });
    const bad = await login("from=%3Cscript%3E&prompt=login", { cookie: `${SESSION_COOKIE}=bad` });
    expect(bad.store.startAttempt.mock.calls[0][0]).toMatchObject({ trigger: "unknown", cookiePresent: true, tokenHash: null, forcedPrompt: true });
  });

  it("寫不進去不影響登入", async () => {
    const fail = vi.fn(async () => { throw new Error("down"); });
    const { response } = await login("from=button", {}, attemptStore({ startAttempt: fail }));
    expect(response.headers.get("location")).toContain(discovery.authorization_endpoint);

    const store = attemptStore({ finishAttempt: fail });
    const done = await callback(`code=abc&state=${flow.state}`, store, flow, { fetch: await okRoutes() });
    expect(done.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(true);
  });

  it("寫入掛住：500 毫秒後照常去登入", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn((url, { signal } = {}) => (String(url).includes("/rpc/")
      ? new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason), { once: true }); })
      : Promise.resolve(new Response(JSON.stringify(discovery), { headers: { "Content-Type": "application/json" } }))));
    const pending = handleLogin(get("/api/auth/login?from=button"), { config, fetch: fetchImpl, encKey });
    await vi.advanceTimersByTimeAsync(500);
    expect((await pending).headers.get("location")).toContain(discovery.authorization_endpoint);
  });

  it("成功：記 success，並發短效的「剛登入」標記（JS 讀得到、不含身分）", async () => {
    const store = attemptStore();
    const response = await callback(`code=abc&state=${flow.state}`, store, flow, { fetch: await okRoutes() });
    expect(store.finishAttempt).toHaveBeenCalledWith(ATTEMPT, "success");
    const returned = response.headers.getSetCookie().find((c) => c.startsWith(`${LOGIN_RETURNED_COOKIE}=`));
    expect(returned).toBe(`${LOGIN_RETURNED_COOKIE}=1; Path=/; Secure; SameSite=Lax; Max-Age=600`);
  });

  it("失敗：記失敗代碼，不發標記", async () => {
    const store = attemptStore();
    const response = await callback(`error=access_denied&state=${flow.state}`, store);
    expect(store.finishAttempt).toHaveBeenCalledWith(ATTEMPT, "logto_access_denied");
    expect(response.headers.getSetCookie().some((c) => c.startsWith(`${LOGIN_RETURNED_COOKIE}=`))).toBe(false);
  });

  it.each(["code=abc&state=other", "error=access_denied&state=other", "code=abc", "error=access_denied"])(
    "先開始的登入晚回來（%s）：不記到另一次登入、也不清掉它的流程 cookie", async (query) => {
      const store = attemptStore();
      const response = await callback(query, store, { ...flow, handoff: "h.1.x" });
      expect(response.headers.get("location")).toMatch(/^\/\?auth_error=/);
      expect(store.finishAttempt).not.toHaveBeenCalled();
      expect(response.headers.getSetCookie()).toEqual([]);
    }
  );

  it("Logto 連不上：開始就失敗的也有結果", async () => {
    const store = attemptStore();
    await handleLogin(get("/api/auth/login?from=button"), { config, fetch: fakeFetch([]), store, encKey });
    expect(store.finishAttempt).toHaveBeenCalledWith(store.startAttempt.mock.calls[0][0].id, "sso_unavailable");
  });

  it("流程 cookie 裡的路徑回來時重驗", async () => {
    const response = await callback(`code=abc&state=${flow.state}`, attemptStore(), { ...flow, returnTo: "https://x.example/" }, { fetch: await okRoutes() });
    expect(response.headers.get("location")).toBe("/");
  });
});

describe("GET /api/auth/session", () => {
  const token = "t".repeat(43);
  const now = Date.parse("2026-12-02T12:00:00Z");
  const request = (extra = {}) => get("/api/auth/session", { "x-nlc-auth": "1", cookie: `${SESSION_COOKIE}=${token}`, ...extra });
  const baseSession = {
    id: "s1",
    profile_id: "profile-1",
    logto_refresh_token_enc: null,
    member_snapshot: { profile: confirmedProfile },
    member_checked_at: "2026-12-02T06:00:00Z",
    idle_expires_at: "2027-03-02T12:00:00Z",
    absolute_expires_at: "2027-12-02T08:00:00Z"
  };

  it("沒帶自訂標頭 403；沒有 cookie 是 signed_out", async () => {
    expect((await handleSession(get("/api/auth/session", { cookie: `${SESSION_COOKIE}=${token}` }), { config, store: fakeStore(), encKey })).status).toBe(403);
    const response = await handleSession(get("/api/auth/session", { "x-nlc-auth": "1" }), { config, store: fakeStore(), encKey });
    expect(await response.json()).toEqual({ state: "signed_out" });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("session 不在了：signed_out 並清 cookie；資料庫連不上：503，不當成登出", async () => {
    let response = await handleSession(request(), { config, store: fakeStore(), encKey });
    expect(await response.json()).toEqual({ state: "signed_out" });
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");

    response = await handleSession(request(), { config, store: fakeStore({ touch: vi.fn(async () => { throw new Error("down"); }) }), encKey });
    expect(response.status).toBe(503);
  });

  it("用 cookie 的雜湊查；會員資料新鮮就直接回狀態", async () => {
    const store = fakeStore({ touch: vi.fn(async () => baseSession) });
    const response = await handleSession(request(), { config, store, encKey, now: () => now });
    expect(store.touch).toHaveBeenCalledWith(sha256Hex(token));
    expect(await response.json()).toMatchObject({ state: "signed_in", block: null, profile_id: "profile-1" });
  });

  it("會員資料超過 24 小時：用保管的 token 續期、重問 nlc-session、寫回（含輪替後的新 token）", async () => {
    const stale = { ...baseSession, member_checked_at: "2026-12-01T06:00:00Z", logto_refresh_token_enc: encryptSecret("rt-old", encKey) };
    const store = fakeStore({ touch: vi.fn(async () => stale) });
    const inactive = { ...confirmedProfile, member_context_membership_lifecycle_state: "inactive" };
    const fetchImpl = fakeFetch([
      discoveryRoute,
      [discovery.token_endpoint, (init) => {
        const body = new URLSearchParams(init.body);
        expect(body.get("grant_type")).toBe("refresh_token");
        expect(body.get("refresh_token")).toBe("rt-old");
        expect(body.has("scope")).toBe(false);
        return { body: { access_token: "at-2", id_token: "id-2", refresh_token: "rt-new" } };
      }],
      [`${env.SUPABASE_URL}/functions/v1/nlc-session`, () => ({ body: { edge_session: true, profile: inactive } })]
    ]);
    const response = await handleSession(request(), { config, store, encKey, fetch: fetchImpl, now: () => now });
    expect((await response.json()).state).toBe("inactive");
    const [sessionId, snapshot, rotated] = store.updateMember.mock.calls[0];
    expect(sessionId).toBe("s1");
    expect(snapshot.profile).toEqual(inactive);
    expect(decryptSecret(rotated, encKey)).toBe("rt-new");
  });

  it("重查時 Logto 拒絕：丟掉保管的 token，沿用上次的資料；連不上：什麼都不動", async () => {
    const stale = { ...baseSession, member_checked_at: "2026-12-01T06:00:00Z", logto_refresh_token_enc: encryptSecret("rt-old", encKey) };
    let store = fakeStore({ touch: vi.fn(async () => stale) });
    let fetchImpl = fakeFetch([discoveryRoute, [discovery.token_endpoint, () => ({ status: 400, body: { error: "invalid_grant" } })]]);
    let response = await handleSession(request(), { config, store, encKey, fetch: fetchImpl, now: () => now });
    expect((await response.json()).state).toBe("signed_in");
    expect(store.dropLogtoToken).toHaveBeenCalledWith("s1");

    _resetOidcCaches();
    store = fakeStore({ touch: vi.fn(async () => stale) });
    fetchImpl = fakeFetch([discoveryRoute, [discovery.token_endpoint, () => ({ status: 503 })]]);
    response = await handleSession(request(), { config, store, encKey, fetch: fetchImpl, now: () => now });
    expect((await response.json()).state).toBe("signed_in");
    expect(store.dropLogtoToken).not.toHaveBeenCalled();
    expect(store.updateMember).not.toHaveBeenCalled();
  });
});

describe("POST /api/auth/logout", () => {
  const token = "t".repeat(43);

  it("只收 POST＋自訂標頭", async () => {
    expect((await handleLogout(get("/api/auth/logout"), { config, store: fakeStore(), encKey })).status).toBe(405);
    const noHeader = new Request(`${ORIGIN}/api/auth/logout`, { method: "POST", headers: { cookie: `${SESSION_COOKIE}=${token}` } });
    expect((await handleLogout(noHeader, { config, store: fakeStore(), encKey })).status).toBe(403);
  });

  it("撤銷 session、到 Logto 撤銷保管的 token、清 cookie", async () => {
    const store = fakeStore({ revoke: vi.fn(async () => encryptSecret("rt-1", encKey)) });
    const fetchImpl = fakeFetch([discoveryRoute, [discovery.revocation_endpoint, () => ({ body: {} })]]);
    const request = new Request(`${ORIGIN}/api/auth/logout`, {
      method: "POST",
      headers: { "x-nlc-auth": "1", origin: ORIGIN, cookie: `${SESSION_COOKIE}=${token}` }
    });
    const response = await handleLogout(request, { config, store, encKey, fetch: fetchImpl });
    expect(await response.json()).toEqual({ ok: true });
    expect(store.revoke).toHaveBeenCalledWith(sha256Hex(token), "logout");
    const revokeCall = fetchImpl.calls.find((call) => call.url === discovery.revocation_endpoint);
    expect(new URLSearchParams(revokeCall.init.body).get("token")).toBe("rt-1");
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
  });
});
