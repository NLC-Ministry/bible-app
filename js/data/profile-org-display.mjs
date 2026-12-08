// 個人頁顯示的大區／牧區／小組（#711）。
//
// applyNlcProfile 刻意在伺服器回傳空值時保留手機記住的舊值（避免同步不完整時把資料清掉），
// 但加入計畫／團隊的檢查看的是伺服器上的 profiles.pastoral_zone。會員中心的歸屬被撤銷或還沒確認時，
// 伺服器已經是空的，畫面卻還顯示舊的「士林」，會友就不知道自己為什麼被擋。
// 所以另外記一份「伺服器最後一次回傳的組織欄位」（server_org），畫面只看這一份；
// state.currentUser 上原本的欄位與保護都不動。

const ORG_FIELDS = ["great_region", "pastoral_zone", "small_group"];

function clean(value) {
  return String(value ?? "").trim();
}

/**
 * 從伺服器回傳的 profile 取出組織欄位，空值照樣保留為 ""。
 * payload 完全沒有這些欄位時回傳 null（代表這份資料不能拿來判斷）。
 */
export function serverOrgFromProfile(profile) {
  if (!profile || typeof profile !== "object") return null;
  if (!ORG_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(profile, field))) return null;
  return Object.fromEntries(ORG_FIELDS.map((field) => [field, clean(profile[field])]));
}

/** 畫面要顯示的組織欄位：有伺服器的值就用伺服器的，否則退回手機記住的值。 */
export function orgForDisplay(user) {
  const source = user?.server_org && typeof user.server_org === "object" ? user.server_org : user || {};
  return Object.fromEntries(ORG_FIELDS.map((field) => [field, clean(source[field])]));
}
