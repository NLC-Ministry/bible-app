// #737 登入改版 2/4：速讀自己簽的 10 分鐘短效票。
//   簽發：Vercel POST /api/auth/token（server/auth/ticket.mjs、handlers.mjs）
//   驗證：Edge Function 共用的 supabase/functions/_shared/app-ticket.mjs（nlc-data、nlc-session、recover-plan）
import { beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
import * as jose from "jose";
import {
  APP_TICKET_DEFAULT_AUDIENCE,
  APP_TICKET_ISSUER,
  APP_TICKET_TTL_SEC,
  APP_TICKET_TYP,
  appTicketHttpError,
  createAppTicketVerifier,
  isAppTicket,
  loadAppTicketSession,
  parseAppTicketJwks
} from "../supabase/functions/_shared/app-ticket.mjs";
import { readAuthConfig } from "../server/auth/config.mjs";
import { SESSION_COOKIE } from "../server/auth/cookies.mjs";
import { sha256Hex } from "../server/auth/crypto.mjs";
import { _resetTicketSignerCache, loadTicketSigner } from "../server/auth/ticket.mjs";
import { handleToken } from "../server/auth/handlers.mjs";

const PROFILE_ID = "11111111-2222-4333-8444-555555555555";
const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ORIGIN = "https://bible.example.test";

let signingJwk, publicJwks, otherSigningJwk, rotatedJwk;
beforeAll(async () => {
  const make = async (kid) => {
    const { privateKey, publicKey } = await jose.generateKeyPair("ES256", { extractable: true });
    return {
      priv: { ...(await jose.exportJWK(privateKey)), kid, alg: "ES256", use: "sig" },
      pub: { ...(await jose.exportJWK(publicKey)), kid, alg: "ES256", use: "sig" }
    };
  };
  const main = await make("t1");
  const other = await make("t1"); // 同一個 kid、不同金鑰：冒牌的簽發者
  const rotated = await make("t2");
  signingJwk = main.priv;
  otherSigningJwk = other.priv;
  rotatedJwk = rotated;
  publicJwks = { keys: [main.pub] };
});

function verifierFor(env) {
  return createAppTicketVerifier({ jose, getEnv: (name) => env[name] });
}
const defaultVerifier = () => verifierFor({ NLC_APP_TICKET_JWKS: JSON.stringify(publicJwks) });

async function sign(claims = {}, { jwk = signingJwk, header = {}, iat, exp, omit = [] } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = {
    iss: APP_TICKET_ISSUER,
    aud: APP_TICKET_DEFAULT_AUDIENCE,
    sub: PROFILE_ID,
    sid: SESSION_ID,
    iat: iat ?? now,
    exp: exp ?? (iat ?? now) + APP_TICKET_TTL_SEC,
    ...claims
  };
  for (const key of omit) delete body[key];
  return new jose.SignJWT(body)
    .setProtectedHeader({ alg: "ES256", typ: APP_TICKET_TYP, kid: jwk.kid, ...header })
    .sign(await jose.importJWK(jwk, "ES256"));
}

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

describe("短效票的格式判斷與設定", () => {
  it("只看標頭的 typ 分流（不代表驗過）", async () => {
    expect(isAppTicket(await sign())).toBe(true);
    expect(isAppTicket(`${b64({ alg: "ES384", typ: "at+jwt" })}.${b64({ sub: "x" })}.sig`)).toBe(false);
    expect(isAppTicket("opaque-logto-token")).toBe(false);
    expect(isAppTicket("")).toBe(false);
    expect(isAppTicket(null)).toBe(false);
  });

  it("公鑰設定：收 JWKS 或單把 JWK；沒設定、格式錯、混進私鑰都不接受", () => {
    expect(parseAppTicketJwks(JSON.stringify(publicJwks))).toEqual({ ok: true, jwks: publicJwks });
    expect(parseAppTicketJwks(JSON.stringify(publicJwks.keys[0]))).toEqual({ ok: true, jwks: publicJwks });
    expect(parseAppTicketJwks("")).toEqual({ ok: false, reason: "not_configured" });
    expect(parseAppTicketJwks(undefined)).toEqual({ ok: false, reason: "not_configured" });
    expect(parseAppTicketJwks("{not json")).toEqual({ ok: false, reason: "misconfigured" });
    expect(parseAppTicketJwks(JSON.stringify({ keys: [] }))).toEqual({ ok: false, reason: "misconfigured" });
    expect(parseAppTicketJwks(JSON.stringify({ keys: [signingJwk] }))).toEqual({ ok: false, reason: "misconfigured" });
  });

  it("錯誤對應：設定問題 503，其他一律 401 invalid_app_ticket", () => {
    expect(appTicketHttpError("not_configured")).toEqual({ status: 503, error: "app_ticket_not_configured" });
    expect(appTicketHttpError("misconfigured")).toEqual({ status: 503, error: "app_ticket_not_configured" });
    for (const reason of ["expired", "bad_signature", "claim_aud", "session_revoked", "malformed"]) {
      expect(appTicketHttpError(reason)).toEqual({ status: 401, error: "invalid_app_ticket" });
    }
  });
});

describe("Edge Function 驗短效票", () => {
  it("正確的票：身分直接是 profile_id，附 session id", async () => {
    const result = await defaultVerifier().verify(await sign());
    expect(result).toEqual({ ok: true, profileId: PROFILE_ID, sessionId: SESSION_ID });
  });

  it.each([
    ["過期", () => sign({}, { iat: Math.floor(Date.now() / 1000) - 700, exp: Math.floor(Date.now() / 1000) - 100 }), "expired"],
    ["別把金鑰簽的（同 kid）", () => sign({}, { jwk: otherSigningJwk }), "bad_signature"],
    ["aud 不對", () => sign({ aud: "someone-else" }), "claim_aud"],
    ["iss 不對", () => sign({ iss: "https://sso.example.test/oidc" }), "claim_iss"],
    ["typ 不對", () => sign({}, { header: { typ: "JWT" } }), "claim_typ"],
    ["不認得的 kid", () => sign({}, { jwk: rotatedJwk.priv }), "unknown_key"],
    ["沒有 sid", () => sign({}, { omit: ["sid"] }), "claim_sid"],
    ["sub 不是 profile UUID", () => sign({ sub: "logto-sub-1" }), "claim_sub"],
    ["sid 不是 UUID", () => sign({ sid: "x" }), "claim_sid"],
    ["效期超過 15 分鐘", () => sign({}, { exp: Math.floor(Date.now() / 1000) + 3600 }), "claim_lifetime"],
    ["alg=none 的偽造票", async () => `${b64({ alg: "none", typ: APP_TICKET_TYP })}.${b64({ iss: APP_TICKET_ISSUER, aud: APP_TICKET_DEFAULT_AUDIENCE, sub: PROFILE_ID, sid: SESSION_ID, exp: 9999999999 })}.`, "unsupported_alg"],
    ["拿公鑰當 HS256 密鑰的偽造票", async () => {
      const secret = new TextEncoder().encode(JSON.stringify(publicJwks.keys[0]));
      return new jose.SignJWT({ iss: APP_TICKET_ISSUER, aud: APP_TICKET_DEFAULT_AUDIENCE, sub: PROFILE_ID, sid: SESSION_ID })
        .setProtectedHeader({ alg: "HS256", typ: APP_TICKET_TYP, kid: "t1" }).setIssuedAt().setExpirationTime("5m").sign(secret);
    }, "unsupported_alg"],
    ["亂碼", async () => "a.b.c", "malformed"]
  ])("拒絕：%s", async (_label, make, reason) => {
    expect(await defaultVerifier().verify(await make())).toEqual({ ok: false, reason });
  });

  it("iat／exp 一起往未來推（效期差看起來正常）也不收；iat 早於 15 分鐘前也不收", async () => {
    const now = Math.floor(Date.now() / 1000);
    const yearAhead = now + 365 * 24 * 3600;
    expect(await defaultVerifier().verify(await sign({}, { iat: yearAhead, exp: yearAhead + 600 }))).toEqual({ ok: false, reason: "claim_iat" });
    expect(await defaultVerifier().verify(await sign({}, { iat: now + 120, exp: now + 720 }))).toEqual({ ok: false, reason: "claim_iat" });
    // exp 還沒到（時鐘誤差內）但 iat 太舊
    expect((await defaultVerifier().verify(await sign({}, { iat: now - 1000, exp: now + 10 }))).ok).toBe(false);
  });

  it("容許 30 秒內的時鐘誤差", async () => {
    const now = Math.floor(Date.now() / 1000);
    expect((await defaultVerifier().verify(await sign({}, { iat: now - 620, exp: now - 20 }))).ok).toBe(true);
  });

  it("換鑰：公鑰設定裡同時有新舊兩把時，兩種票都過", async () => {
    const verifier = verifierFor({ NLC_APP_TICKET_JWKS: JSON.stringify({ keys: [...publicJwks.keys, rotatedJwk.pub] }) });
    expect((await verifier.verify(await sign())).ok).toBe(true);
    expect((await verifier.verify(await sign({}, { jwk: rotatedJwk.priv }))).ok).toBe(true);
  });

  it("aud 可以用 NLC_APP_TICKET_AUDIENCE 改（staging／正式站分開時用）", async () => {
    const verifier = verifierFor({ NLC_APP_TICKET_JWKS: JSON.stringify(publicJwks), NLC_APP_TICKET_AUDIENCE: "edge-staging" });
    expect((await verifier.verify(await sign({ aud: "edge-staging" }))).ok).toBe(true);
    expect(await verifier.verify(await sign())).toEqual({ ok: false, reason: "claim_aud" });
  });

  it("沒設公鑰：不放行（not_configured）", async () => {
    expect(await verifierFor({}).verify(await sign())).toEqual({ ok: false, reason: "not_configured" });
  });
});

describe("session 撤銷檢查（app_sessions）", () => {
  function fakeAdmin(row, error = null) {
    const calls = [];
    const builder = {
      select: (cols) => { calls.push(["select", cols]); return builder; },
      eq: (col, value) => { calls.push(["eq", col, value]); return builder; },
      is: (col, value) => { calls.push(["is", col, value]); return builder; },
      gt: (col, value) => { calls.push(["gt", col, value]); return builder; },
      maybeSingle: async () => ({ data: row, error })
    };
    return { calls, from: (table) => { calls.push(["from", table]); return builder; } };
  }
  const ticket = { profileId: PROFILE_ID, sessionId: SESSION_ID };
  const now = Date.parse("2026-12-02T08:00:00Z");

  it("只認沒撤銷、沒過期、而且屬於這個 profile 的 session", async () => {
    const admin = fakeAdmin({ id: SESSION_ID, logto_sub: "logto-sub-1" });
    expect(await loadAppTicketSession(admin, ticket, "id, logto_sub", now)).toEqual({ id: SESSION_ID, logto_sub: "logto-sub-1" });
    expect(admin.calls).toEqual([
      ["from", "app_sessions"],
      ["select", "id, logto_sub"],
      ["eq", "id", SESSION_ID],
      ["eq", "profile_id", PROFILE_ID],
      ["is", "revoked_at", null],
      ["gt", "idle_expires_at", "2026-12-02T08:00:00.000Z"],
      ["gt", "absolute_expires_at", "2026-12-02T08:00:00.000Z"]
    ]);
  });

  it("撤銷了（查不到）回 null；查詢失敗丟錯，不當成有效", async () => {
    expect(await loadAppTicketSession(fakeAdmin(null), ticket, "id", now)).toBeNull();
    await expect(loadAppTicketSession(fakeAdmin(null, { code: "XX000" }), ticket, "id", now)).rejects.toThrow("app_session_lookup_failed");
  });
});

describe("Vercel 簽發（server/auth/ticket.mjs）", () => {
  it("只放 iss、aud、sub、sid、iat、exp；10 分鐘；ES256＋kid＋typ", async () => {
    _resetTicketSignerCache();
    const signer = await loadTicketSigner(JSON.stringify(signingJwk), APP_TICKET_DEFAULT_AUDIENCE);
    const now = Date.parse("2026-12-02T08:00:00Z");
    const { ticket, expiresAt } = await signer.sign({ profileId: PROFILE_ID, sessionId: SESSION_ID, now });
    const header = jose.decodeProtectedHeader(ticket);
    expect(header).toEqual({ alg: "ES256", typ: APP_TICKET_TYP, kid: "t1" });
    const claims = jose.decodeJwt(ticket);
    expect(Object.keys(claims).sort()).toEqual(["aud", "exp", "iat", "iss", "sid", "sub"]);
    expect(claims).toMatchObject({ iss: APP_TICKET_ISSUER, aud: APP_TICKET_DEFAULT_AUDIENCE, sub: PROFILE_ID, sid: SESSION_ID });
    expect(claims.exp - claims.iat).toBe(600);
    expect(expiresAt).toBe(new Date((claims.exp) * 1000).toISOString());
  });

  it("簽出來的票 Edge Function 驗得過", async () => {
    _resetTicketSignerCache();
    const signer = await loadTicketSigner(JSON.stringify(signingJwk), APP_TICKET_DEFAULT_AUDIENCE);
    const { ticket } = await signer.sign({ profileId: PROFILE_ID, sessionId: SESSION_ID });
    expect(await defaultVerifier().verify(ticket)).toEqual({ ok: true, profileId: PROFILE_ID, sessionId: SESSION_ID });
  });

  it("私鑰設定不對就丟錯：公鑰、沒 kid、不是 P-256", async () => {
    _resetTicketSignerCache();
    await expect(loadTicketSigner(JSON.stringify(publicJwks.keys[0]), "a")).rejects.toThrow();
    _resetTicketSignerCache();
    const { kid, ...noKid } = signingJwk;
    await expect(loadTicketSigner(JSON.stringify(noKid), "a")).rejects.toThrow();
    _resetTicketSignerCache();
    await expect(loadTicketSigner("", "a")).rejects.toThrow();
    _resetTicketSignerCache();
    await expect(loadTicketSigner(JSON.stringify({ ...signingJwk, crv: "P-384" }), "a")).rejects.toThrow();
  });

  it("身分不是 UUID 就不簽", async () => {
    _resetTicketSignerCache();
    const signer = await loadTicketSigner(JSON.stringify(signingJwk), APP_TICKET_DEFAULT_AUDIENCE);
    await expect(signer.sign({ profileId: "logto-sub", sessionId: SESSION_ID })).rejects.toThrow();
    await expect(signer.sign({ profileId: PROFILE_ID, sessionId: "" })).rejects.toThrow();
  });
});

describe("POST /api/auth/token", () => {
  const baseEnv = {
    NLC_AUTH_CLIENT_ID: "web-client",
    NLC_AUTH_CLIENT_SECRET: "web-secret",
    SUPABASE_URL: "https://db.example.test",
    SUPABASE_ANON_KEY: "anon",
    SUPABASE_SERVICE_ROLE_KEY: "service",
    AUTH_TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString("base64url")
  };
  const cookieToken = "c".repeat(43);
  const session = {
    id: SESSION_ID,
    profile_id: PROFILE_ID,
    idle_expires_at: "2027-03-01T00:00:00Z",
    absolute_expires_at: "2027-12-01T00:00:00Z"
  };
  const post = (headers = {}, method = "POST") => new Request(`${ORIGIN}/api/auth/token`, {
    method,
    headers: { "x-nlc-auth": "1", origin: ORIGIN, cookie: `${SESSION_COOKIE}=${cookieToken}`, ...headers }
  });
  const deps = (store, envOverrides = {}) => {
    _resetTicketSignerCache();
    return {
      config: readAuthConfig({ ...baseEnv, AUTH_TICKET_SIGNING_KEY: JSON.stringify(signingJwk), ...envOverrides }),
      store,
      encKey: Buffer.alloc(32, 7)
    };
  };
  const store = (touch) => ({ touch: vi.fn(touch) });

  it("只收 POST＋自訂標頭＋本站 Origin", async () => {
    const s = store(async () => session);
    expect((await handleToken(post({}, "GET"), deps(s))).status).toBe(405);
    expect((await handleToken(post({ "x-nlc-auth": "" }), deps(s))).status).toBe(403);
    expect((await handleToken(post({ origin: "https://evil.example" }), deps(s))).status).toBe(403);
    expect(s.touch).not.toHaveBeenCalled();
  });

  it("有效 session：用 cookie 的雜湊查，簽一張 10 分鐘的票，不給快取", async () => {
    const s = store(async () => session);
    const response = await handleToken(post(), deps(s));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(s.touch).toHaveBeenCalledWith(sha256Hex(cookieToken));
    const body = await response.json();
    expect(body).toMatchObject({ token_type: "Bearer", expires_in: 600, profile_id: PROFILE_ID });
    expect(await defaultVerifier().verify(body.ticket)).toEqual({ ok: true, profileId: PROFILE_ID, sessionId: SESSION_ID });
    expect(Date.parse(body.expires_at)).toBe(jose.decodeJwt(body.ticket).exp * 1000);
  });

  it("沒有 cookie 或 session 已撤銷：401 signed_out（後者清 cookie），不簽", async () => {
    const none = await handleToken(post({ cookie: "" }), deps(store(async () => session)));
    expect(none.status).toBe(401);
    expect(await none.json()).toEqual({ state: "signed_out" });

    const revoked = await handleToken(post(), deps(store(async () => null)));
    expect(revoked.status).toBe(401);
    expect(await revoked.json()).toEqual({ state: "signed_out" });
    expect(revoked.headers.get("set-cookie")).toMatch(new RegExp(`^${SESSION_COOKIE}=;.*Max-Age=0`));
  });

  it("資料庫連不上：503，不當成登出", async () => {
    const response = await handleToken(post(), deps(store(async () => { throw new Error("down"); })));
    expect(response.status).toBe(503);
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("沒設或設錯簽章私鑰：503 ticket_not_configured（其他 /api/auth 照常）", async () => {
    const missing = await handleToken(post(), deps(store(async () => session), { AUTH_TICKET_SIGNING_KEY: "" }));
    expect(missing.status).toBe(503);
    expect(await missing.json()).toEqual({ error: "ticket_not_configured" });
    const wrong = await handleToken(post(), deps(store(async () => session), { AUTH_TICKET_SIGNING_KEY: JSON.stringify(publicJwks.keys[0]) }));
    expect(wrong.status).toBe(503);
    expect(readAuthConfig(baseEnv).ok).toBe(true);
  });

  it("金鑰設錯時，沒登入的人照樣是 401 signed_out（先查 session 再載金鑰）", async () => {
    const s = store(async () => null);
    const response = await handleToken(post({ cookie: "" }), deps(s, { AUTH_TICKET_SIGNING_KEY: "" }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ state: "signed_out" });
    const revoked = await handleToken(post(), deps(s, { AUTH_TICKET_SIGNING_KEY: "" }));
    expect(revoked.status).toBe(401);
  });

  it("簽章失敗：JSON 500 ticket_sign_failed，不給快取", async () => {
    const d = deps(store(async () => session));
    d.ticketSigner = { sign: async () => { throw new Error("boom"); } };
    const response = await handleToken(post(), d);
    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "ticket_sign_failed" });
  });

  it("AUTH_TICKET_AUDIENCE 空白或沒設都用預設 aud（和 Edge Function 一致）", () => {
    expect(readAuthConfig({ ...baseEnv, AUTH_TICKET_AUDIENCE: "  " }).ticketAudience).toBe(APP_TICKET_DEFAULT_AUDIENCE);
    expect(readAuthConfig(baseEnv).ticketAudience).toBe(APP_TICKET_DEFAULT_AUDIENCE);
    expect(readAuthConfig({ ...baseEnv, AUTH_TICKET_AUDIENCE: " edge-staging " }).ticketAudience).toBe("edge-staging");
  });

  it("api/auth/token.mjs 只接 POST", () => {
    const entry = readFileSync(new URL("../api/auth/token.mjs", import.meta.url), "utf8");
    expect(entry).toContain("export function POST(request)");
    expect(entry).toContain("handleToken(request)");
    expect(entry).not.toMatch(/export function GET/);
  });
});

describe("Edge Function 接線（過渡期兩種 token 都收）", () => {
  const read = (name) => readFileSync(new URL(`../supabase/functions/${name}/index.ts`, import.meta.url), "utf8");
  const nlcData = read("nlc-data");
  const nlcSession = read("nlc-session");
  const recoverPlan = read("recover-plan");

  it("三支都 import 同一個共用模組並注入 jose 與 Deno.env", () => {
    for (const src of [nlcData, nlcSession, recoverPlan]) {
      expect(src).toContain('from "../_shared/app-ticket.mjs"');
      expect(src).toContain("createAppTicketVerifier({ jose, getEnv: (name) => Deno.env.get(name) })");
    }
  });

  it("nlc-data：短效票先分流，驗不過直接拒絕，不退回 Logto 路徑；身分用 sub＝profile_id", () => {
    const fn = nlcData.slice(nlcData.indexOf("async function resolveProfile("));
    const ticketBranch = fn.indexOf("if (isAppTicket(accessToken)) return await resolveTicketProfile(");
    expect(ticketBranch).toBeGreaterThan(-1);
    expect(ticketBranch).toBeLessThan(fn.indexOf("parseJwt(accessToken)"));

    const ticketFn = nlcData.slice(nlcData.indexOf("async function resolveTicketProfile("), nlcData.indexOf("async function resolveProfile("));
    expect(ticketFn).toContain("await APP_TICKET.verify(token)");
    expect(ticketFn).toContain('loadAppTicketSession(supabaseAdmin, ticket, "id")');
    expect(ticketFn).toContain("fetchProfileData(supabaseAdmin, ticket.profileId)");
    // 查回來的 profile 一定是票上那個人（fetchProfileData 用 id 或 auth_user_id 比對）
    expect(ticketFn).toContain("profile.id !== ticket.profileId");
    expect(ticketFn).not.toContain("user_identities");
    expect(ticketFn).not.toContain("fetchProfileByLogtoSub");
    // 快取鍵是驗過的 session＋profile；每個請求都先驗簽章，過期的票不會因為快取過關
    expect(ticketFn.indexOf("APP_TICKET.verify(token)")).toBeLessThan(ticketFn.indexOf("PROFILE_CACHE.get("));
    expect(ticketFn).toContain("`ticket:${ticket.sessionId}:${ticket.profileId}`");
  });

  it("nlc-data：票的錯誤回 401 invalid_app_ticket／503 app_ticket_not_configured", () => {
    const catchBlock = nlcData.slice(nlcData.lastIndexOf("} catch (err) {"));
    expect(catchBlock).toContain('errorDetails === "invalid_app_ticket"');
    expect(catchBlock).toContain('jsonResponse({ error: "invalid_app_ticket"');
    expect(catchBlock).toContain('errorDetails === "app_ticket_not_configured"');
  });

  it("nlc-data：forced scope 照舊吃 resolveProfile 回來的 profile（票和 Logto 同一條管線）", () => {
    const serve = nlcData.slice(nlcData.indexOf("Deno.serve("));
    expect(serve).toContain("const profile = await resolveProfile(supabaseAdmin, accessToken).finally(endAuth);");
    expect(serve).toContain("await applyForcedScope(query, table, action, profile, supabaseAdmin, requestCache)");
    expect(nlcData).toContain('await applyForcedScope(query, table, "select", profile, supabaseAdmin, requestCache)');
  });

  it("nlc-session：票只讀目前的 profile＋session 存的會員狀態，不打會員中心、不寫 profile", () => {
    const serve = nlcSession.slice(nlcSession.indexOf("Deno.serve("));
    const branch = serve.indexOf("if (isAppTicket(accessToken)) {");
    expect(branch).toBeGreaterThan(-1);
    expect(branch).toBeLessThan(serve.indexOf("verifyLogtoJwt(accessToken"));
    const ticketPart = serve.slice(branch, serve.indexOf("const bearerHeaders"));
    expect(ticketPart).toContain("await APP_TICKET.verify(accessToken)");
    expect(ticketPart).toContain('loadAppTicketSession(supabaseAdmin, ticket, "id, member_snapshot")');
    expect(ticketPart).toContain('.eq("id", ticket.profileId)');
    expect(ticketPart).toContain("edge_session: true");
    expect(ticketPart).not.toContain("upsert");
    // 資料庫暫時查不到 → 503 auth_verification_unavailable（不是 500）；停用帳號 → 401
    expect(ticketPart).toContain('return jsonResponse({ error: "auth_verification_unavailable" }, 503);');
    expect(ticketPart).not.toMatch(/throw ticketProfileError/);
    expect(ticketPart).toContain("ticketProfile.is_active === false");
    expect(ticketPart).not.toContain("memberHubUrl");
  });

  it("recover-plan：目前登入者可以是票（取 session 的 logto_sub）；舊帳號那段照舊要新鮮的 Logto 登入", () => {
    const serve = recoverPlan.slice(recoverPlan.indexOf("Deno.serve("));
    expect(serve).toContain("isAppTicket(sourceToken)");
    expect(serve).toContain("await verifySourceTicket(sourceToken, supabaseAdmin)");
    const fn = recoverPlan.slice(recoverPlan.indexOf("async function verifySourceTicket("), recoverPlan.indexOf("Deno.serve("));
    expect(fn).toContain('loadAppTicketSession(supabaseAdmin, ticket, "id, logto_sub")');
    expect(fn).toContain("sub: session.logto_sub");
    // 舊帳號（target）：一定是 Logto token＋id_token、nonce、auth_time，不收票
    expect(serve).toContain("await verifyAccessToken(targetToken, issuer, allowedClients, \"recover-plan:target\")");
    expect(serve).toContain("verifyLogtoJwt(targetIdToken, issuer)");
    expect(serve).toContain("auth_time_missing");
    expect(serve).not.toContain("isAppTicket(targetToken)");
  });
});

describe("實際執行 Edge Function 裡的票路徑（抽出函式、注入假的資料庫）", () => {
  const read = (name) => readFileSync(new URL(`../supabase/functions/${name}/index.ts`, import.meta.url), "utf8");
  const extract = (src, start, end) => {
    const from = src.indexOf(start);
    const to = src.indexOf(end, from);
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    return src.slice(from, to);
  };
  const cacheMod = import("../supabase/functions/_shared/edge-cache.mjs");
  const sharedMod = import("../supabase/functions/_shared/app-ticket.mjs");

  function fakeAdmin({
    sessionRow = { id: SESSION_ID, logto_sub: "logto-sub-1" },
    failSession = false,
    identityRow = { profile_id: PROFILE_ID, profile: { is_active: true } },
    failIdentity = false
  } = {}) {
    const lookups = [];
    return {
      lookups,
      from(table) {
        lookups.push(table);
        const builder = {
          select: () => builder, eq: () => builder, is: () => builder, gt: () => builder,
          maybeSingle: async () => {
            if (table === "user_identities") return failIdentity ? { data: null, error: { code: "XX" } } : { data: identityRow, error: null };
            return failSession ? { data: null, error: { code: "XX" } } : { data: sessionRow, error: null };
          }
        };
        return builder;
      }
    };
  }

  async function loadNlcData() {
    const { createTtlCache } = await cacheMod;
    const shared = await sharedMod;
    const src = read("nlc-data");
    const code = transformSync(
      `${extract(src, "async function resolveTicketProfile(", "async function resolveProfile(")}\nreturn { resolveTicketProfile };`,
      { loader: "ts" }
    ).code;
    const PROFILE_CACHE = createTtlCache({ ttlMs: 30000 });
    const fetchProfileData = vi.fn(async (_admin, id) => (id === PROFILE_ID ? { id: PROFILE_ID, role_id: "member" } : null));
    const APP_TICKET = verifierFor({ NLC_APP_TICKET_JWKS: JSON.stringify(publicJwks) });
    const fns = new Function("APP_TICKET", "appTicketHttpError", "loadAppTicketSession", "PROFILE_CACHE", "fetchProfileData", code)(
      APP_TICKET, shared.appTicketHttpError, shared.loadAppTicketSession, PROFILE_CACHE, fetchProfileData
    );
    return { ...fns, fetchProfileData, PROFILE_CACHE };
  }

  it("nlc-data：有效的票＋有效的 session → 票上那個人的 profile；之後 30 秒內用快取", async () => {
    const { resolveTicketProfile, fetchProfileData } = await loadNlcData();
    const admin = fakeAdmin();
    expect(await resolveTicketProfile(admin, await sign())).toEqual({ id: PROFILE_ID, role_id: "member" });
    expect(await resolveTicketProfile(admin, await sign())).toEqual({ id: PROFILE_ID, role_id: "member" });
    expect(fetchProfileData).toHaveBeenCalledTimes(1);
    expect(admin.lookups).toEqual(["app_sessions"]);
  });

  it("nlc-data：session 撤銷 → invalid_app_ticket；查詢失敗 → auth_verification_unavailable（503）", async () => {
    const { resolveTicketProfile } = await loadNlcData();
    await expect(resolveTicketProfile(fakeAdmin({ sessionRow: null }), await sign())).rejects.toThrow("invalid_app_ticket");
    await expect(resolveTicketProfile(fakeAdmin({ failSession: true }), await sign())).rejects.toThrow("auth_verification_unavailable");
  });

  it("nlc-data：快取裡有這個 session，過期或簽章錯的票照樣被擋", async () => {
    const { resolveTicketProfile } = await loadNlcData();
    await resolveTicketProfile(fakeAdmin(), await sign());
    const now = Math.floor(Date.now() / 1000);
    await expect(resolveTicketProfile(fakeAdmin(), await sign({}, { iat: now - 700, exp: now - 100 }))).rejects.toThrow("invalid_app_ticket");
    await expect(resolveTicketProfile(fakeAdmin(), await sign({}, { jwk: otherSigningJwk }))).rejects.toThrow("invalid_app_ticket");
    await expect(resolveTicketProfile(fakeAdmin(), await sign({ aud: "x" }))).rejects.toThrow("invalid_app_ticket");
  });

  it("nlc-data：帳號已停用（觸發器被繞過、session 還在）→ invalid_app_ticket，也不進快取", async () => {
    const { resolveTicketProfile, fetchProfileData, PROFILE_CACHE } = await loadNlcData();
    fetchProfileData.mockImplementation(async () => ({ id: PROFILE_ID, is_active: false }));
    await expect(resolveTicketProfile(fakeAdmin(), await sign())).rejects.toThrow("invalid_app_ticket");
    expect(PROFILE_CACHE.get(`ticket:${SESSION_ID}:${PROFILE_ID}`)).toBeUndefined();
  });

  it("nlc-data：查回來的 profile 不是票上那個人 → 不放行", async () => {
    const { resolveTicketProfile, fetchProfileData } = await loadNlcData();
    fetchProfileData.mockImplementation(async () => ({ id: "99999999-2222-4333-8444-555555555555" }));
    await expect(resolveTicketProfile(fakeAdmin(), await sign())).rejects.toThrow("profile_identity_not_found");
  });

  it("recover-plan：目前登入者的 sub 取自 session 的 logto_sub；撤銷、壞票都 401", async () => {
    const shared = await sharedMod;
    const src = read("recover-plan");
    const code = transformSync(
      `${extract(src, "function nonEmptyString(", "function randomNonce(")}\n${extract(src, "async function verifySourceTicket(", "Deno.serve(")}\nreturn { verifySourceTicket };`,
      { loader: "ts" }
    ).code;
    const APP_TICKET = verifierFor({ NLC_APP_TICKET_JWKS: JSON.stringify(publicJwks) });
    const { verifySourceTicket } = new Function("APP_TICKET", "appTicketHttpError", "loadAppTicketSession", code)(
      APP_TICKET, shared.appTicketHttpError, shared.loadAppTicketSession
    );
    expect(await verifySourceTicket(await sign(), fakeAdmin())).toEqual({ ok: true, sub: "logto-sub-1" });
    expect(await verifySourceTicket(await sign(), fakeAdmin({ sessionRow: null }))).toEqual({ ok: false, error: "invalid_token", status: 401 });
    expect(await verifySourceTicket(await sign({ aud: "x" }), fakeAdmin())).toEqual({ ok: false, error: "invalid_token", status: 401 });
    expect(await verifySourceTicket(await sign(), fakeAdmin({ failSession: true }))).toEqual({ ok: false, error: "auth_verification_unavailable", status: 503 });
    // session 記的 Logto sub 已改指向別的帳號（合併或改綁）、找不到、帳號停用 → 401；查詢失敗 → 503
    const other = "99999999-2222-4333-8444-555555555555";
    expect(await verifySourceTicket(await sign(), fakeAdmin({ identityRow: { profile_id: other, profile: { is_active: true } } }))).toEqual({ ok: false, error: "invalid_token", status: 401 });
    expect(await verifySourceTicket(await sign(), fakeAdmin({ identityRow: null }))).toEqual({ ok: false, error: "invalid_token", status: 401 });
    expect(await verifySourceTicket(await sign(), fakeAdmin({ identityRow: { profile_id: PROFILE_ID, profile: { is_active: false } } }))).toEqual({ ok: false, error: "invalid_token", status: 401 });
    expect(await verifySourceTicket(await sign(), fakeAdmin({ failIdentity: true }))).toEqual({ ok: false, error: "auth_verification_unavailable", status: 503 });
  });
});
