// 補送離線紀錄時，這張登入憑證是不是 owner 本人的（#826）。
// 伺服器只看憑證決定寫到誰身上，所以核對的是「實際要送出的那一張」，不是畫面上的狀態：
// 別的分頁換人登入後，重新取到的會是另一個人的。看不出是誰就當作不是，紀錄留著下次再送。
export function bearerBelongsTo(auth, accessToken, owner) {
  // 短效票的 sub 就是 profile id（supabase/functions/_shared/app-ticket.mjs）
  const subject = auth?._parseJwt?.(accessToken)?.sub;
  if (!subject || !owner) return false;
  if (subject === owner) return true;
  // 舊的 Logto token 的 sub 是 Logto 帳號；身分快照記著它對應哪個會員
  let identity = null;
  try { identity = JSON.parse(localStorage.getItem("offline_trusted_identity") || "null"); } catch (_) {}
  return identity?.logtoSub === subject && identity?.profile?.id === owner;
}
