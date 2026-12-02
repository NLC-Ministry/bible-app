// #736 跟 Logto 打交道：discovery、組登入網址、換 token（client_secret_basic）、撤銷、驗 id_token。
import { createRemoteJWKSet, jwtVerify } from "jose";

const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const TOKEN_TIMEOUT_MS = 8000;

let discoveryCache = { issuer: "", at: 0, value: null };
let jwksCache = { uri: "", value: null };

export function _resetOidcCaches() {
  discoveryCache = { issuer: "", at: 0, value: null };
  jwksCache = { uri: "", value: null };
}

async function fetchWithTimeout(fetchImpl, url, init = {}, timeoutMs = TOKEN_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function getDiscovery(issuer, fetchImpl = fetch, now = Date.now()) {
  if (discoveryCache.value && discoveryCache.issuer === issuer && now - discoveryCache.at < DISCOVERY_TTL_MS) {
    return discoveryCache.value;
  }
  const response = await fetchWithTimeout(fetchImpl, `${issuer}/.well-known/openid-configuration`, {
    headers: { Accept: "application/json" }
  });
  if (!response.ok) throw Object.assign(new Error(`oidc_discovery_failed_${response.status}`), { transient: true });
  const value = await response.json();
  if (!value?.authorization_endpoint || !value?.token_endpoint || !value?.jwks_uri) {
    throw Object.assign(new Error("oidc_discovery_incomplete"), { transient: true });
  }
  discoveryCache = { issuer, at: now, value };
  return value;
}

export function buildAuthorizeUrl(discovery, config, { redirectUri, state, challenge, nonce, prompt = "consent", maxAge = null }) {
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: config.scopes,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    nonce,
    prompt
  });
  if (config.resource) params.set("resource", config.resource);
  if (maxAge !== null) params.set("max_age", String(maxAge));
  return `${discovery.authorization_endpoint}?${params}`;
}

function basicAuth(config) {
  const raw = `${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`;
  return `Basic ${Buffer.from(raw, "utf8").toString("base64")}`;
}

/**
 * 打 token 端點。回傳：
 *   { ok: true, tokens }
 *   { ok: false, rejected: true, error }   Logto 明確拒絕（400／401／403）
 *   { ok: false, rejected: false, error }  連不上、逾時、5xx：暫時性
 */
async function tokenRequest(discovery, config, params, fetchImpl) {
  try {
    const response = await fetchWithTimeout(fetchImpl, discovery.token_endpoint, {
      method: "POST",
      headers: {
        Authorization: basicAuth(config),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json"
      },
      body: new URLSearchParams(params)
    });
    const body = await response.json().catch(() => ({}));
    if (response.ok && body?.access_token) return { ok: true, tokens: body };
    const rejected = [400, 401, 403].includes(response.status);
    return { ok: false, rejected, error: String(body?.error || `http_${response.status}`) };
  } catch (err) {
    return { ok: false, rejected: false, error: err?.name === "AbortError" ? "timeout" : "network" };
  }
}

export function exchangeCode(discovery, config, { code, verifier, redirectUri }, fetchImpl = fetch) {
  const params = { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri };
  if (config.resource) params.resource = config.resource;
  return tokenRequest(discovery, config, params, fetchImpl);
}

// 不帶 scope：沿用登入時授予的範圍（#627 的教訓）。
export function refreshTokens(discovery, config, refreshToken, fetchImpl = fetch) {
  const params = { grant_type: "refresh_token", refresh_token: refreshToken };
  if (config.resource) params.resource = config.resource;
  return tokenRequest(discovery, config, params, fetchImpl);
}

/** 盡力撤銷；失敗不影響登出。 */
export async function revokeRefreshToken(discovery, config, refreshToken, fetchImpl = fetch) {
  const endpoint = discovery.revocation_endpoint;
  if (!endpoint || !refreshToken) return false;
  try {
    const response = await fetchWithTimeout(fetchImpl, endpoint, {
      method: "POST",
      headers: { Authorization: basicAuth(config), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: refreshToken, token_type_hint: "refresh_token" })
    }, 4000);
    return response.ok;
  } catch (_) {
    return false;
  }
}

function getJwks(uri) {
  if (!jwksCache.value || jwksCache.uri !== uri) {
    jwksCache = {
      uri,
      value: createRemoteJWKSet(new URL(uri), { timeoutDuration: 5000, cooldownDuration: 30000, cacheMaxAge: 10 * 60 * 1000 })
    };
  }
  return jwksCache.value;
}

/** 驗 id_token 的簽章、iss、aud、exp、nonce。成功回 payload，失敗丟錯。 */
export async function verifyIdToken(idToken, discovery, config, expectedNonce, keySource = null) {
  const { payload } = await jwtVerify(idToken, keySource || getJwks(discovery.jwks_uri), {
    issuer: discovery.issuer || config.issuer,
    audience: config.clientId,
    clockTolerance: 60
  });
  if (!payload.sub) throw new Error("id_token_missing_sub");
  if (payload.nonce !== expectedNonce) throw new Error("id_token_nonce_mismatch");
  return payload;
}
