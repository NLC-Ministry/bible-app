// #736 Vercel /api/auth 的設定，全部來自伺服器端環境變數（不會進 config.js）。
//
//   NLC_AUTH_CLIENT_ID / NLC_AUTH_CLIENT_SECRET  Logto「Traditional Web」應用（和前端 SPA 的 NLC_CLIENT_ID 不同）
//   NLC_LOGTO_ISSUER                              同 config.js（預設教會 SSO）
//   NLC_PLATFORM_RESOURCE                         同 config.js（access token 的 resource）
//   NLC_AUTH_SCOPES                               選填；預設見 DEFAULT_SCOPES
//   SUPABASE_URL / SUPABASE_ANON_KEY              同 config.js（呼叫 nlc-session 用）
//   SUPABASE_SERVICE_ROLE_KEY                     讀寫 app_sessions（只給伺服器）
//   AUTH_TOKEN_ENC_KEY                            32 bytes 的 base64／base64url，加密保管的 Logto refresh token
//   AUTH_TICKET_SIGNING_KEY                       選填（#737）：簽短效票的 P-256 私鑰 JWK；沒設時只有 /api/auth/token 回 503
//   AUTH_TICKET_AUDIENCE                          選填（#737）：票的 aud，要和 Edge Function 的 NLC_APP_TICKET_AUDIENCE 相同

import { APP_TICKET_DEFAULT_AUDIENCE } from "../../supabase/functions/_shared/app-ticket.mjs";

export const DEFAULT_ISSUER = "https://sso.newlife.org.tw/oidc";
export const DEFAULT_RESOURCE = "https://platform.newlife.org.tw";
// offline_access＋prompt=consent：正式授予 offline_access，refresh token 不綁 Logto 登入狀態（#736）。
export const DEFAULT_SCOPES = "openid profile email phone offline_access member:read.basic";

const REQUIRED = [
  "NLC_AUTH_CLIENT_ID",
  "NLC_AUTH_CLIENT_SECRET",
  "SUPABASE_URL",
  "SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "AUTH_TOKEN_ENC_KEY"
];

function clean(value) {
  return String(value ?? "").trim();
}

/** 讀設定；缺必要值時回 { ok: false, missing }，呼叫端回 503，不把哪個值缺了告訴瀏覽器。 */
export function readAuthConfig(env = process.env) {
  const missing = REQUIRED.filter((name) => !clean(env[name]));
  if (missing.length) return { ok: false, missing };
  return {
    ok: true,
    issuer: clean(env.NLC_LOGTO_ISSUER || DEFAULT_ISSUER).replace(/\/+$/, ""),
    clientId: clean(env.NLC_AUTH_CLIENT_ID),
    clientSecret: clean(env.NLC_AUTH_CLIENT_SECRET),
    resource: clean(env.NLC_PLATFORM_RESOURCE || DEFAULT_RESOURCE),
    scopes: clean(env.NLC_AUTH_SCOPES || DEFAULT_SCOPES),
    supabaseUrl: clean(env.SUPABASE_URL).replace(/\/+$/, ""),
    supabaseAnonKey: clean(env.SUPABASE_ANON_KEY),
    serviceRoleKey: clean(env.SUPABASE_SERVICE_ROLE_KEY),
    encKey: clean(env.AUTH_TOKEN_ENC_KEY),
    ticketSigningKey: clean(env.AUTH_TICKET_SIGNING_KEY),
    // 空白也當成沒設（和 Edge Function 的 NLC_APP_TICKET_AUDIENCE 一樣先 trim 再退回預設）
    ticketAudience: clean(env.AUTH_TICKET_AUDIENCE) || APP_TICKET_DEFAULT_AUDIENCE
  };
}
