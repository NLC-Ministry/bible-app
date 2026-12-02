// #736 隨機值、雜湊、PKCE、保管 Logto refresh token 的加解密（AES-256-GCM）。
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export function base64url(buffer) {
  return Buffer.from(buffer).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text) {
  return Buffer.from(String(text).replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

export function randomToken(bytes = 32) {
  return base64url(randomBytes(bytes));
}

export function sha256Hex(text) {
  return createHash("sha256").update(String(text)).digest("hex");
}

export function pkceChallenge(verifier) {
  return base64url(createHash("sha256").update(verifier).digest());
}

/** AUTH_TOKEN_ENC_KEY：32 bytes 的 base64 或 base64url。格式不對就丟錯，不要默默用弱金鑰。 */
export function parseEncKey(raw) {
  const key = fromBase64url(String(raw || "").trim());
  if (key.length !== 32) throw new Error("AUTH_TOKEN_ENC_KEY must decode to 32 bytes");
  return key;
}

const VERSION = "v1";

export function encryptSecret(plain, key) {
  if (plain == null || plain === "") return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return [VERSION, base64url(iv), base64url(cipher.getAuthTag()), base64url(body)].join(".");
}

/** 解不開（金鑰換過、內容被改）回 null：當成沒有保管 token，不讓整個請求失敗。 */
export function decryptSecret(sealed, key) {
  if (!sealed) return null;
  try {
    const [version, iv, tag, body] = String(sealed).split(".");
    if (version !== VERSION || !iv || !tag || !body) return null;
    const decipher = createDecipheriv("aes-256-gcm", key, fromBase64url(iv));
    decipher.setAuthTag(fromBase64url(tag));
    return Buffer.concat([decipher.update(fromBase64url(body)), decipher.final()]).toString("utf8");
  } catch (_) {
    return null;
  }
}
