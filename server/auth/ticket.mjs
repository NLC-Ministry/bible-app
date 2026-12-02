// #737 簽發短效票（規則與驗證端共用 supabase/functions/_shared/app-ticket.mjs）。
// 私鑰 AUTH_TICKET_SIGNING_KEY 只在 Vercel；Edge Function 只有公鑰（NLC_APP_TICKET_JWKS）。
// 產生金鑰：node scripts/generate-app-ticket-key.mjs
import { SignJWT, importJWK } from "jose";
import {
  APP_TICKET_ALG,
  APP_TICKET_ISSUER,
  APP_TICKET_TTL_SEC,
  APP_TICKET_TYP,
  APP_TICKET_UUID_RE
} from "../../supabase/functions/_shared/app-ticket.mjs";

let signerCache = { raw: null, audience: null, value: null };

export function _resetTicketSignerCache() {
  signerCache = { raw: null, audience: null, value: null };
}

/** AUTH_TICKET_SIGNING_KEY：P-256 私鑰的 JWK（JSON），要有 kid。不對就丟錯（呼叫端回 503）。 */
export async function loadTicketSigner(raw, audience) {
  if (signerCache.value && signerCache.raw === raw && signerCache.audience === audience) return signerCache.value;
  const jwk = JSON.parse(String(raw || "").trim() || "null");
  if (!jwk || jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.d || typeof jwk.kid !== "string" || !jwk.kid) {
    throw new Error("AUTH_TICKET_SIGNING_KEY must be a P-256 private JWK with a kid");
  }
  if (!audience) throw new Error("ticket audience missing");
  const key = await importJWK(jwk, APP_TICKET_ALG);
  const kid = jwk.kid;

  const value = {
    kid,
    async sign({ profileId, sessionId, now = Date.now() }) {
      if (!APP_TICKET_UUID_RE.test(String(profileId || "")) || !APP_TICKET_UUID_RE.test(String(sessionId || ""))) {
        throw new Error("ticket_subject_invalid");
      }
      const iat = Math.floor(now / 1000);
      const exp = iat + APP_TICKET_TTL_SEC;
      const ticket = await new SignJWT({ sid: String(sessionId) })
        .setProtectedHeader({ alg: APP_TICKET_ALG, typ: APP_TICKET_TYP, kid })
        .setIssuer(APP_TICKET_ISSUER)
        .setAudience(audience)
        .setSubject(String(profileId))
        .setIssuedAt(iat)
        .setExpirationTime(exp)
        .sign(key);
      return { ticket, expiresIn: APP_TICKET_TTL_SEC, expiresAt: new Date(exp * 1000).toISOString() };
    }
  };
  signerCache = { raw, audience, value };
  return value;
}
