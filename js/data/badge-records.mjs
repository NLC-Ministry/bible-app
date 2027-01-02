// 獎章的本機紀錄（解鎖日期、通知旗標、合成鐵獎、各階段遍數快取）依帳號分開（#826）。
//
// 平常照舊用原本的鍵，讀寫的程式（gamification.js、utils.js、plan.js）不用知道帳號；
// 這裡只在換人時把整組搬走／搬回：
//   登出 → stashBadgeRecords：搬進 badge_records:<profile id>，原本的鍵清掉。
//   登入 → claimBadgeRecords：不是自己的先搬走，再把自己上次的搬回來。
// 這些紀錄伺服器沒有，直接刪掉的話同一個人再登入，解鎖日期會變成今天、鐵獎要重新合成。

const OWNER_KEY = "badge_records_owner";
const ARCHIVE_PREFIX = "badge_records:";
const UNLOCKED_KEY = "unlocked_badges";

const EXACT_KEYS = new Set([UNLOCKED_KEY, "church_r1final_synthesized", "church_r1final_iron_tier"]);
const KEY_PREFIXES = ["date_unlocked_", "notified_", "church_r1final_rounds_", "church_stage_completed_rounds_"];

export function isBadgeRecordKey(key) {
  return EXACT_KEYS.has(key) || KEY_PREFIXES.some(prefix => key.startsWith(prefix)) || key.endsWith("_unlocked");
}

const NO_STORAGE = { getItem: () => null, setItem() {}, removeItem() {} };

// 讀寫獎章紀錄都用它，不要直接用 localStorage：別的分頁換人登入後，裝置上的紀錄是那個人的，
// 還停在上一個人的這一頁讀不到、也寫不進去。
export function ownBadgeStorage() {
  const owner = localStorage.getItem(OWNER_KEY);
  const current = globalThis.state?.currentProfileId;
  return owner && current && owner !== current ? NO_STORAGE : localStorage;
}

function parseJson(raw, fallback) {
  try {
    return JSON.parse(raw || "null") ?? fallback;
  } catch (_) {
    return fallback;
  }
}

function readActive(storage) {
  const records = {};
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key && isBadgeRecordKey(key)) records[key] = storage.getItem(key);
  }
  return records;
}

function removeActive(storage) {
  Object.keys(readActive(storage)).forEach(key => storage.removeItem(key));
}

// 先存的那份優先（日期要維持第一次解鎖那天），已解鎖清單取聯集。
function mergeRecords(saved, later) {
  const merged = { ...later, ...saved };
  const unlocked = [saved, later].flatMap(records => parseJson(records[UNLOCKED_KEY], []));
  if (unlocked.length) merged[UNLOCKED_KEY] = JSON.stringify([...new Set(unlocked)]);
  return merged;
}

// 主人標記（只有 id）刻意留著：登出後、整頁重新載入前才寫進來的，還是算上一個人的。
export function stashBadgeRecords(storage) {
  const owner = storage.getItem(OWNER_KEY);
  const active = readActive(storage);
  if (owner && Object.keys(active).length) {
    const archiveKey = ARCHIVE_PREFIX + owner;
    try {
      storage.setItem(archiveKey, JSON.stringify(mergeRecords(parseJson(storage.getItem(archiveKey), {}), active)));
    } catch (error) {
      // 空間不夠就不留：寧可之後日期重算，也不能讓下一個人看到
      console.warn("[Badges] Records could not be kept for the next sign-in.", error);
    }
  }
  removeActive(storage);
}

// 更新前的紀錄沒記主人：看得出是別人留下的才不收。舊版登出不會清 cached_user_profile，
// 但會清身分快照，所以沒有身分快照時比對姓名。
function legacyRecordsBelongTo(storage, { id, name }) {
  const identityId = parseJson(storage.getItem("offline_trusted_identity"), {}).profile?.id;
  if (identityId) return identityId === id;
  const cachedName = parseJson(storage.getItem("cached_user_profile"), {}).name;
  return !cachedName || cachedName === name;
}

export function claimBadgeRecords(storage, { id, name = "" }) {
  if (!id) return;
  const owner = storage.getItem(OWNER_KEY);
  const archiveKey = ARCHIVE_PREFIX + id;
  const archived = storage.getItem(archiveKey);
  if (owner === id && !archived) return;
  if (owner && owner !== id) stashBadgeRecords(storage);
  else if (!owner && !legacyRecordsBelongTo(storage, { id, name })) removeActive(storage);

  storage.setItem(OWNER_KEY, id);
  if (!archived) return;
  Object.entries(mergeRecords(parseJson(archived, {}), readActive(storage)))
    .forEach(([key, value]) => storage.setItem(key, value));
  storage.removeItem(archiveKey);
}
