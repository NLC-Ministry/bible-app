// #798：「剛登入成功回來」的標記。伺服器在登入成功時發（server/auth/cookies.mjs 的 LOGIN_RETURNED_COOKIE），
// 10 分鐘有效，JS 讀得到，裡面沒有身分。只用來決定問不到伺服器時的畫面：
// 請他「再試一次」，而不是叫剛登入完的人再登入一次。登入與否一律以伺服器的回答為準。
export const LOGIN_RETURNED_COOKIE = "nlc_login_returned";

export function hasLoginReturned(doc = document) {
  try {
    return doc.cookie.split(";").some((part) => part.trim() === `${LOGIN_RETURNED_COOKIE}=1`);
  } catch (_) {
    return false;
  }
}

export function clearLoginReturned(doc = document) {
  try {
    doc.cookie = `${LOGIN_RETURNED_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;
  } catch (_) {
    // 清不掉：10 分鐘後自己失效
  }
}
