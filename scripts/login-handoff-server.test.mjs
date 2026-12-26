// #787 主畫面 App 用 LINE 登入的伺服器端：/api/auth/login?handoff=、callback、/api/auth/handoff。
// 資料庫的狀態轉移在 scripts/db-behavior.test.mjs；這裡的 store 是記憶體替身。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { readAuthConfig } from "../server/auth/config.mjs";
import { FLOW_COOKIE, SESSION_COOKIE, decodeFlow, encodeFlow, parseCookies } from "../server/auth/cookies.mjs";
import { encryptSecret, parseEncKey, sha256Hex } from "../server/auth/crypto.mjs";
import { HANDOFF_APPROVE_COOKIE, HANDOFF_COOKIE, handoffSessionToken, issueHandoff, verifyChallenge } from "../server/auth/handoff.mjs";
import { _resetOidcCaches } from "../server/auth/oidc.mjs";
import { handleCallback, handleHandoff, handleLogin, handleLogout } from "../server/auth/handlers.mjs";

const ORIGIN = "https://bible.example.test";
const ISSUER = "https://sso.example.test/oidc";
const ENC_KEY = Buffer.alloc(32, 7).toString("base64url");
const encKey = parseEncKey(ENC_KEY);
const config = readAuthConfig({
  NLC_AUTH_CLIENT_ID: "web-client", NLC_AUTH_CLIENT_SECRET: "web-secret", NLC_LOGTO_ISSUER: ISSUER,
  SUPABASE_URL: "https://db.example.test", SUPABASE_ANON_KEY: "anon", SUPABASE_SERVICE_ROLE_KEY: "service", AUTH_TOKEN_ENC_KEY: ENC_KEY
});
const discovery = { issuer: ISSUER, authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks` };
const LOGIN_ID = "22222222-2222-4222-8222-222222222222";
const NOW = Date.parse("2026-12-25T08:00:00Z");
const MIN = 60_000;

let now;
let keys;
let store;
let nlcStatus;

const fetchImpl = async (url) => {
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.includes(".well-known")) return reply(discovery);
  if (url === discovery.token_endpoint) {
    const id = await new SignJWT({ sub: "sub-1", nonce: "n".repeat(32) }).setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(ISSUER).setAudience("web-client").setIssuedAt().setExpirationTime("10m").sign(keys.privateKey);
    return reply({ access_token: "at", id_token: id, refresh_token: "rt" });
  }
  if (url.endsWith("/nlc-session")) {
    return nlcStatus === 200
      ? reply({ edge_session: true, profile: { id: "profile-1", name: "王小明", phone: "0912345678" } })
      : reply({ error: "profile_resolution_failed" }, nlcStatus);
  }
  throw new TypeError(`unexpected fetch ${url}`);
};
const deps = () => ({ config, store, encKey, fetch: fetchImpl, keySource: keys.jwks, now: () => now });

const cookieHeader = (cookies) => Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
const get = (path, cookies = {}, headers = {}) => new Request(`${ORIGIN}${path}`, { headers: { cookie: cookieHeader(cookies), ...headers } });
const call = async (body, cookies = {}, headers = { "x-nlc-auth": "1", origin: ORIGIN }) => {
  const response = await handleHandoff(new Request(`${ORIGIN}/api/auth/handoff`, {
    method: body ? "POST" : "GET",
    headers: { cookie: cookieHeader(cookies), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {})
  }), deps());
  return { status: response.status, body: await response.json(), set: setCookies(response), raw: response.headers.getSetCookie() };
};
const setCookies = (response) => Object.assign({}, ...response.headers.getSetCookie().map((line) => parseCookies(line.split(";")[0])));
const start = async (cookies) => {
  const { body, set } = await call({ action: "start" }, cookies);
  return { ...body, secretCookie: set[HANDOFF_COOKIE] };
};
const callback = (flow, query = "code=abc") => handleCallback(get(`/api/auth/callback?${query}&state=${"s".repeat(32)}`, {
  [FLOW_COOKIE]: encodeFlow({ state: "s".repeat(32), verifier: "v".repeat(43), nonce: "n".repeat(32), returnTo: "/", createdAt: now - MIN, app: "browser", ...flow })
}), deps());

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  _resetOidcCaches();
  now = NOW;
  nlcStatus = 200;
  store = {
    recordFailure: vi.fn(async () => {}),
    create: vi.fn(async () => ({ id: "s1" })),
    touch: vi.fn(async () => null),
    revoke: vi.fn(async () => null),
    storeHandoff: vi.fn(async () => true),
    getHandoff: vi.fn(async () => null),
    approveHandoff: vi.fn(async () => "approved"),
    claimHandoff: vi.fn(async () => "waiting"),
    cancelHandoff: vi.fn(async () => {})
  };
  if (!keys) {
    keys = await generateKeyPair("RS256");
    keys.jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" }] });
  }
});

describe("挑戰值", () => {
  it("改過內容、換金鑰、過期都不收", () => {
    const { challenge, hash, exp } = issueHandoff("", encKey, NOW);
    expect(verifyChallenge(challenge, encKey, NOW)).toEqual({ hash, exp });
    expect(verifyChallenge(challenge.replace(String(exp), String(exp + 999)), encKey, NOW)).toBeNull();
    expect(verifyChallenge(challenge, Buffer.alloc(32, 1), NOW)).toBeNull();
    expect(verifyChallenge(challenge, encKey, NOW + 60 * MIN)).toBeNull();
    for (const raw of [null, "", "a.b.c", "../x"]) expect(verifyChallenge(raw, encKey, NOW)).toBeNull();
  });
});

describe("POST /api/auth/handoff start", () => {
  it("密鑰只放 HttpOnly＋Strict cookie，回應沒有密鑰；重複呼叫沿用，快到期才換", async () => {
    const { body, set, raw } = await call({ action: "start" });
    const secret = set[HANDOFF_COOKIE].split(".")[0];
    expect(raw[0]).toMatch(/HttpOnly; SameSite=Strict/);
    expect(JSON.stringify(body)).not.toContain(secret);
    expect(body.challenge.startsWith(`${sha256Hex(secret)}.`)).toBe(true);
    expect(body.code).toMatch(/^[1-9]\d$/);
    expect(body.expires_in).toBe(3600);

    now += 20 * MIN;
    expect((await start({ [HANDOFF_COOKIE]: set[HANDOFF_COOKIE] })).challenge).toBe(body.challenge);
    now += 20 * MIN;
    expect((await start({ [HANDOFF_COOKIE]: set[HANDOFF_COOKIE] })).challenge).not.toBe(body.challenge);
  });

  it("沒有自訂標頭或跨站都擋；不認得的動作 400", async () => {
    expect((await call({ action: "start" }, {}, {})).status).toBe(403);
    expect((await call({ action: "claim" }, {}, { "x-nlc-auth": "1", origin: "https://evil.example" })).status).toBe(403);
    expect((await call({ action: "x" })).status).toBe(400);
  });
});

describe("登入與回呼", () => {
  it("login?handoff= 一律顯示登入頁、流程帶著挑戰值；不合法就到確認頁說明", async () => {
    const { challenge } = await start();
    const response = await handleLogin(get(`/api/auth/login?handoff=${challenge}`), deps());
    const params = new URL(response.headers.get("location")).searchParams;
    expect(params.get("prompt")).toBe("login consent");
    expect(params.has("direct_sign_in")).toBe(false);
    expect(decodeFlow(setCookies(response)[FLOW_COOKIE]).handoff).toBe(challenge);

    for (const bad of ["", "nope"]) {
      const rejected = await handleLogin(get(`/api/auth/login?handoff=${bad}`), deps());
      expect(rejected.headers.get("location")).toBe("/login-handoff?error=handoff_expired");
    }
  });

  it("登入成功只暫存、不建 session、不發登入 cookie", async () => {
    const { challenge } = await start();
    const response = await callback({ handoff: challenge });
    expect(response.headers.get("location")).toBe(`/login-handoff?h=${encodeURIComponent(challenge)}`);
    expect(store.create).not.toHaveBeenCalled();
    const cookies = setCookies(response);
    expect(cookies).not.toHaveProperty(SESSION_COOKIE);
    expect(store.storeHandoff.mock.calls[0][0]).toMatchObject({
      challengeHash: challenge.split(".")[0], approveTokenHash: sha256Hex(cookies[HANDOFF_APPROVE_COOKIE]), profileId: "profile-1", logtoSub: "sub-1"
    });
  });

  it("失敗留在確認頁、帶著挑戰值可以重試，照樣記失敗原因", async () => {
    const { challenge } = await start();
    nlcStatus = 409;
    expect((await callback({ handoff: challenge })).headers.get("location"))
      .toBe(`/login-handoff?error=account_unresolved&h=${encodeURIComponent(challenge)}`);
    expect(store.recordFailure).toHaveBeenCalledWith(expect.objectContaining({ code: "account_unresolved" }));
  });

  it("在登入頁停到過期、或已經核准過：不暫存／不換人", async () => {
    const { challenge } = await start();
    store.storeHandoff.mockResolvedValue(false);
    expect((await callback({ handoff: challenge })).headers.get("location")).toBe("/login-handoff?error=handoff_used");
    store.storeHandoff.mockClear();
    now += 61 * MIN;
    expect((await callback({ handoff: challenge })).headers.get("location")).toBe("/login-handoff?error=handoff_expired");
    expect(store.storeHandoff).not.toHaveBeenCalled();
  });

  it("一般登入成功會作廢還沒領的交接", async () => {
    const response = await callback({});
    expect(response.headers.get("location")).toBe("/");
    expect(setCookies(response)[HANDOFF_COOKIE]).toBe("");
    expect(setCookies(response)[SESSION_COOKIE]).toHaveLength(43);
  });
});

describe("確認頁", () => {
  const approveToken = "a".repeat(43);
  const cookies = { [HANDOFF_APPROVE_COOKIE]: approveToken };

  it("只給姓名、遮罩帳號和核對數字；數字和主畫面 App 相同", async () => {
    const { challenge, code } = await start();
    store.getHandoff.mockResolvedValue({
      challenge_hash: challenge.split(".")[0], login_id: LOGIN_ID, state: "pending",
      member_snapshot: { profile: { id: "profile-1", name: "王小明", phone: "0912345678" } }
    });
    const status = async (h) => (await handleHandoff(get(`/api/auth/handoff?h=${encodeURIComponent(h)}`, cookies, { "x-nlc-auth": "1" }), deps())).json();
    expect(await status(challenge)).toEqual({ state: "pending", login_id: LOGIN_ID, code, name: "王小明", account: "0912-***-678" });
    expect(store.getHandoff).toHaveBeenCalledWith(sha256Hex(approveToken));

    // 舊分頁重新整理：cookie 已經是另一次交接的，不顯示那個帳號；網址沒帶 h 也不顯示
    expect(await status((await start()).challenge)).toEqual({ state: "none" });
    expect(await status("")).toEqual({ state: "none" });
  });

  it("核准要確認 cookie 和畫面上的 login_id", async () => {
    expect((await call({ action: "approve", login_id: LOGIN_ID })).body).toEqual({ state: "none" });
    expect((await call({ action: "approve", login_id: "x" }, cookies)).body).toEqual({ state: "none" });
    expect(store.approveHandoff).not.toHaveBeenCalled();
    expect((await call({ action: "approve", login_id: LOGIN_ID }, cookies)).body).toEqual({ state: "approved" });
    expect(store.approveHandoff).toHaveBeenCalledWith(sha256Hex(approveToken), LOGIN_ID);
  });
});

describe("主畫面 App 領取", () => {
  it("沒有密鑰領不到，而且不查資料庫", async () => {
    const { challenge } = await start();
    for (const forged of ["", challenge, `${"x".repeat(43)}.${challenge.split(".").slice(1).join(".")}`]) {
      expect((await call({ action: "claim" }, { [HANDOFF_COOKIE]: forged })).body).toEqual({ state: "expired" });
    }
    expect(store.claimHandoff).not.toHaveBeenCalled();
  });

  it("等待時不動 cookie；領到就發登入 cookie、清密鑰；重領得到同一個 token", async () => {
    const { secretCookie, challenge } = await start();
    const cookies = { [HANDOFF_COOKIE]: secretCookie };
    const waiting = await call({ action: "claim" }, cookies);
    expect(waiting.body).toEqual({ state: "waiting" });
    expect(waiting.raw).toEqual([]);

    store.claimHandoff.mockResolvedValue("signed_in");
    const first = await call({ action: "claim" }, cookies);
    const again = await call({ action: "claim" }, cookies);
    expect(first.body).toEqual({ state: "signed_in" });
    expect(first.set[HANDOFF_COOKIE]).toBe("");
    expect(first.set[SESSION_COOKIE]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(again.set[SESSION_COOKIE]).toBe(first.set[SESSION_COOKIE]);
    expect(store.claimHandoff).toHaveBeenLastCalledWith(challenge.split(".")[0], sha256Hex(first.set[SESSION_COOKIE]), expect.any(String));
  });

  it("挑戰值快到期才登入的人，過期後還有時間領取", async () => {
    const { secretCookie } = await start();
    store.claimHandoff.mockResolvedValue("signed_in");
    now += 85 * MIN;
    expect((await call({ action: "claim" }, { [HANDOFF_COOKIE]: secretCookie })).body.state).toBe("signed_in");
    now += 6 * MIN;
    expect((await call({ action: "claim" }, { [HANDOFF_COOKIE]: secretCookie })).body.state).toBe("expired");
  });

  it("已經登入就不覆蓋；停用的帳號說明；資料庫連不上回 503 而且不清密鑰", async () => {
    const { secretCookie } = await start();
    const cookies = { [HANDOFF_COOKIE]: secretCookie };
    store.touch.mockResolvedValueOnce({ id: "s0" });
    expect((await call({ action: "claim" }, { ...cookies, [SESSION_COOKIE]: "t".repeat(43) })).body).toEqual({ state: "already_signed_in" });
    expect(store.claimHandoff).not.toHaveBeenCalled();
    // 上次領取的 cookie 換好了、回應內容沒讀到：密鑰已清，仍要認得已經登入
    store.touch.mockResolvedValueOnce({ id: "s0" });
    expect((await call({ action: "claim" }, { [SESSION_COOKIE]: "t".repeat(43) })).body).toEqual({ state: "already_signed_in" });

    store.claimHandoff.mockRejectedValueOnce(Object.assign(new Error("rpc"), { detail: "app_session_profile_inactive" }));
    expect((await call({ action: "claim" }, cookies)).body).toEqual({ state: "inactive" });
    store.claimHandoff.mockRejectedValueOnce(new Error("down"));
    const down = await call({ action: "claim" }, cookies);
    expect([down.status, down.raw]).toEqual([503, []]);
  });

  it.each([["期限內", 0], ["密鑰剛過期", 91 * 60_000]])("領取的回應沒送到就登出（%s）：照樣撤銷那個 session", async (_label, later) => {
    const { secretCookie, challenge } = await start();
    const base = deps();
    const at = base.now() + later;
    store.revoke.mockResolvedValue(encryptSecret("", encKey));
    const response = await handleLogout(new Request(`${ORIGIN}/api/auth/logout`, {
      method: "POST", headers: { "x-nlc-auth": "1", cookie: cookieHeader({ [HANDOFF_COOKIE]: secretCookie }) }
    }), { ...base, now: () => at });
    expect(store.revoke).toHaveBeenCalledWith(sha256Hex(handoffSessionToken(secretCookie.split(".")[0], encKey)), "logout");
    expect(setCookies(response)[HANDOFF_COOKIE]).toBe("");
    // 先作廢再撤銷：反過來的話，途中的領取會在撤銷之後才建 session
    expect(store.cancelHandoff).toHaveBeenCalledWith(challenge.split(".")[0]);
    expect(store.cancelHandoff.mock.invocationCallOrder[0]).toBeLessThan(store.revoke.mock.invocationCallOrder[0]);
  });
});
